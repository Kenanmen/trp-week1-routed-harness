import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyRateLimit, makeRetryingFetch, type WaitEvent } from "../src/rate-limit.ts";

// Shapes follow Google's google.rpc error details. The per-day body (with its misleading "1s" delay)
// matches one posted on discuss.ai.google.dev ("429 errors despite waiting after retryDelay").
function geminiBody(quotaId: string, retryDelay: string) {
	return JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED",
		message: "You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests",
		details: [
			{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId, quotaValue: "15" }] },
			{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay },
		] } });
}
const PER_MINUTE = geminiBody("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "41s");
const PER_DAY = geminiBody("GenerateRequestsPerDayPerProjectPerModel-FreeTier", "1s");

test("429 classification: per-minute vs per-day by quotaId, not by the delay", () => {
	assert.deepEqual(classifyRateLimit(PER_MINUTE), { kind: "minute", retryDelaySeconds: 41, quotaIds: ["GenerateRequestsPerMinutePerProjectPerModel-FreeTier"] });
	assert.equal(classifyRateLimit(PER_DAY).kind, "day");
	assert.equal(classifyRateLimit("rate limited", "12").retryDelaySeconds, 12); // Retry-After header (NVIDIA/OpenRouter)
	assert.equal(classifyRateLimit("not json").kind, "unknown");
});

function fakeFetch(responses: Array<[number, string]>, seen: Array<{ url: string; body: any }>) {
	return (async (url: any, init?: any) => {
		seen.push({ url: String(url), body: init?.body });
		const [status, body] = responses.shift()!;
		return new Response(body, { status, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
}

test("per-minute 429: waits Google's retryDelay and resends the same request (same URL = same model)", async () => {
	const seen: any[] = [], events: WaitEvent[] = [], slept: number[] = [];
	const f = makeRetryingFetch(fakeFetch([[429, PER_MINUTE], [200, "{}"]], seen), { maxWaits: 3, maxDelaySeconds: 90 },
		(e) => events.push(e), async (ms) => { slept.push(ms); });
	const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse";
	const res = await f(url, { method: "POST", body: '{"contents":[]}' });
	assert.equal(res.status, 200);
	assert.equal(seen.length, 2);
	assert.equal(seen[1].url, url); // same model
	assert.equal(seen[1].body, seen[0].body); // same request
	assert.deepEqual(slept, [42000]); // 41s + 1s margin
	assert.equal(events[0].action, "wait");
	assert.equal(events[0].kind, "minute");
});

test("per-day 429: not waited on, passed straight through", async () => {
	const seen: any[] = [], events: WaitEvent[] = [], slept: number[] = [];
	const f = makeRetryingFetch(fakeFetch([[429, PER_DAY]], seen), { maxWaits: 3, maxDelaySeconds: 90 }, (e) => events.push(e), async (ms) => { slept.push(ms); });
	const res = await f("https://x/models/m:streamGenerateContent", { method: "POST", body: "{}" });
	assert.equal(res.status, 429);
	assert.equal(await res.text(), PER_DAY); // body still readable by Pi
	assert.equal(seen.length, 1);
	assert.deepEqual(slept, []);
	assert.equal(events[0].action, "pass-through");
	assert.equal(events[0].kind, "day");
});

test("waits are bounded: max waits and max delay", async () => {
	const seen: any[] = [];
	const f = makeRetryingFetch(fakeFetch([[429, PER_MINUTE], [429, PER_MINUTE], [429, PER_MINUTE]], seen), { maxWaits: 2, maxDelaySeconds: 90 }, () => {}, async () => {});
	assert.equal((await f("https://x", { method: "POST", body: "{}" })).status, 429);
	assert.equal(seen.length, 3); // first try + 2 waits
	const long = geminiBody("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "300s");
	const seen2: any[] = [];
	const g = makeRetryingFetch(fakeFetch([[429, long]], seen2), { maxWaits: 3, maxDelaySeconds: 90 }, () => {}, async () => {});
	assert.equal((await g("https://x", { method: "POST", body: "{}" })).status, 429);
	assert.equal(seen2.length, 1);
});

import { Router } from "../src/router.ts";
import { RulesEngine } from "../src/engines/rules.ts";
import { estimatePinnedToA } from "../src/receipt.ts";
import { policy, tmp } from "./helpers.ts";

test("pinned A stays on A after a 429, even with every Gemini key cooling down", () => {
	const r = new Router(policy, new RulesEngine(), { session: "pinA", traceDir: tmp(), pinTier: "A", env: { GEMINI_API_KEY: "g", NVIDIA_API_KEY: "nv" } });
	const msgs = [{ role: "user", content: "x" }] as any;
	const a = r.route(msgs, "user", undefined, 1_000);
	assert.equal(a.tier, "A");
	r.onProviderStatus(a.routeKey, 429, undefined, 1_000);
	r.onDailyLimit(a.routeKey, 1_000);
	r.onAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: "429 quota exceeded" }, 1_000);
	assert.equal(r.route(msgs, "retry", "429 quota exceeded", 2_000).tier, "A");
});

function usage(provider: string, model: string, uncached: number, read: number, output: number): any {
	return { type: "usage", provider, model, tokens: { input_uncached: uncached, cache_read: read, cache_write: 0, output } };
}

test("pinned-to-A estimate uses A's measured cache share, not a perfect cache", () => {
	const g = ["google", "gemini-3.5-flash-lite"] as const;
	// Four A calls with growing prompts; only half of each carried-over prefix was read from cache.
	const rows = [usage(...g, 10_000, 0, 500), usage(...g, 6_000, 5_000, 500), usage(...g, 6_500, 5_500, 500), usage(...g, 7_000, 6_000, 500)];
	const est = estimatePinnedToA(rows, policy);
	assert.ok(Math.abs(est.basis.cache_hit_share - 16_500 / 33_000) < 1e-9);
	assert.match(est.basis.cache_source, /A's own calls/);
	assert.ok(est.perfectCache < est.central && est.central < est.noCache);
	// With a measured 50% share the central estimate sits between the bounds, and the old
	// (perfect-cache) number is the low bound.
	const A = policy.models.A;
	const expectNone = rows.reduce((s, u) => s + (u.tokens.input_uncached + u.tokens.cache_read) * A.input + u.tokens.output * A.output, 0) / 1e6;
	assert.ok(Math.abs(est.noCache - expectNone) < 1e-12);
});

test("pinned-to-A estimate scales B's output by A/B mean output when both are measured", () => {
	const g = ["google", "gemini-3.5-flash-lite"] as const;
	const b = ["nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b"] as const;
	const rows = [usage(...b, 1000, 0, 100), usage(...b, 100, 1000, 100), usage(...b, 100, 1100, 100), usage(...g, 1300, 0, 300), usage(...g, 100, 1300, 300), usage(...g, 100, 1400, 300)];
	const est = estimatePinnedToA(rows, policy);
	assert.equal(est.basis.output_scale, 3);
});

test("bare 429 (NVIDIA: no delay, no quota id) waits the bare steps on the same request, then passes through", async () => {
	const BARE = JSON.stringify({ status: 429, title: "Too Many Requests" });
	assert.equal(classifyRateLimit(BARE).kind, "unknown");
	const seen: any[] = [], events: WaitEvent[] = [], slept: number[] = [];
	const steps = policy.rateLimitWait.bareWaitSeconds;
	assert.deepEqual(steps, [20, 40, 60, 90, 120]);
	const f = makeRetryingFetch(fakeFetch([[429, BARE], [429, BARE], [200, "{}"]], seen), policy.rateLimitWait, (e) => events.push(e), async (ms) => { slept.push(ms); });
	const url = "https://integrate.api.nvidia.com/v1/chat/completions";
	assert.equal((await f(url, { method: "POST", body: '{"model":"nvidia/nemotron-3.5-lightning-30b-a3b"}' })).status, 200);
	assert.deepEqual(slept, [20_000, 40_000]);
	assert.ok(seen.every((s) => s.url === url && s.body === seen[0].body)); // same model, same request
	assert.ok(events.every((e) => e.bare && e.action === "wait"));
	// All steps used: the 429 reaches Pi (and the router's key/route fallback).
	const all = Array.from({ length: steps.length + 1 }, () => [429, BARE] as [number, string]);
	const seen2: any[] = [], ev2: WaitEvent[] = [];
	const g = makeRetryingFetch(fakeFetch(all, seen2), policy.rateLimitWait, (e) => ev2.push(e), async () => {});
	assert.equal((await g(url, { method: "POST", body: "{}" })).status, 429);
	assert.equal(seen2.length, steps.length + 1);
	assert.equal(ev2.at(-1)!.action, "pass-through");
	// A bare 429 that says per-day is not waited on.
	const h = makeRetryingFetch(fakeFetch([[429, "daily request limit reached"]], []), policy.rateLimitWait, () => {}, async () => { throw new Error("should not wait"); });
	assert.equal((await h(url, { method: "POST", body: "{}" })).status, 429);
});

const PER_DAY_REAL = geminiBody("GenerateRequestsPerDayPerProjectPerModel-FreeTier", "6837s");

test("per-day 429 in Best: the wrapper can hand Pi a retryable error instead of Google's final one", async () => {
	const { isRetryableAssistantError } = await import("../node_modules/@earendil-works/pi-ai/dist/utils/retry.js" as any);
	// Google's own wording is final for Pi: this is why the hermes Best run ended.
	assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: `429 ${PER_DAY_REAL}` }), false);
	const f = makeRetryingFetch(fakeFetch([[429, PER_DAY_REAL]], []), policy.rateLimitWait, () => {}, async () => {}, () => "Rate limit: per-day limit reached on google:gemini-3.5-flash-lite. The router will send the retry to tier B. (copperline)");
	const res = await f("https://generativelanguage.googleapis.com/x", { method: "POST", body: "{}" });
	assert.equal(res.status, 429);
	const text = await res.text();
	assert.doesNotMatch(text, /quota exceeded|billing/i);
	assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: `429 ${text}` }), true);
	// Without a replacement (pinned runs), Google's body passes through unchanged.
	const g = makeRetryingFetch(fakeFetch([[429, PER_DAY_REAL]], []), policy.rateLimitWait, () => {}, async () => {});
	assert.equal(await (await g("https://x", { method: "POST", body: "{}" })).text(), PER_DAY_REAL);
});

test("per-day cooldown (3600 s) is not shortened by the 15 s cooldown of the same 429", async () => {
	const { KeyPool } = await import("../src/keys.ts");
	const pool = KeyPool.fromEnv("google", [5, 15, 45], { GEMINI_API_KEY: "g" });
	pool.onStatus(429, 0, 3600);
	pool.onStatus(429, 0);
	assert.ok(pool.secondsUntilFree(0) >= 3600);
	assert.equal(pool.pick(1_000_000), null); // still cooling at ~17 minutes
});

test("after A's daily limit: Best moves to B and stays off A; pinned A does not move", () => {
	const env = { GEMINI_API_KEY: "g", NVIDIA_API_KEY: "nv" };
	const best = new Router(policy, new RulesEngine(), { session: "best", traceDir: tmp(), env });
	best.onDailyLimit("google:gemini-3.5-flash-lite", 0);
	assert.equal(best.canMoveOffDailyLimit("google:gemini-3.5-flash-lite", 1_000), "B");
	// Repeated failing commands would step up to A, but A is cooling down: B is used instead.
	const fail = (i: number) => [
		{ role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: "make test" } }] },
		{ role: "toolResult", toolCallId: `c${i}`, toolName: "bash", content: [{ type: "text", text: "exit code 1" }], isError: true },
	];
	const msgs: any[] = [{ role: "user", content: "fix it" }, ...fail(1), ...fail(2), ...fail(3)];
	const d = best.route(msgs, "continuation", undefined, 2_000);
	assert.equal(d.tier, "B");
	assert.equal(d.rule, "error-keys-exhausted");
	const pinned = new Router(policy, new RulesEngine(), { session: "pinA", traceDir: tmp(), pinTier: "A", env });
	pinned.onDailyLimit("google:gemini-3.5-flash-lite", 0);
	assert.equal(pinned.canMoveOffDailyLimit("google:gemini-3.5-flash-lite", 1_000), null);
	assert.equal(pinned.route(msgs, "retry", "429", 2_000).tier, "A");
});
