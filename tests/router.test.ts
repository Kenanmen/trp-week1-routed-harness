import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { RulesEngine } from "../src/engines/rules.ts";
import { KeyPool } from "../src/keys.ts";
import { Router } from "../src/router.ts";
import { extractFeatures, newMemory, testRunResult, toolEvents } from "../src/signals.ts";
import { assistantCall, policy, tmp, toolResult, user } from "./helpers.ts";

test("signals: failed commands, failing tests and repeated edits are detected", () => {
	const msgs = [
		user("Fix the parser"),
		assistantCall("bash", { command: "python -m pytest tests/test_parse.py" }),
		toolResult("1 failed, 3 passed\nexit code 1", true),
		assistantCall("edit", { path: "src/parse.py" }),
		toolResult("ok"),
		assistantCall("edit", { path: "src/parse.py" }),
		toolResult("ok"),
		assistantCall("edit", { path: "src/parse.py" }),
		toolResult("ok"),
		assistantCall("bash", { command: "pytest" }),
		toolResult("FAILED tests/test_parse.py::test_x", true),
	];
	const f = extractFeatures(msgs, newMemory(), "continuation", null, Date.now());
	assert.equal(f.failingTestRunsInARow, 2);
	assert.equal(f.maxEditsSameFile, 3);
	assert.equal(f.failedCommandsRecent, 2);
	assert.equal(f.lastTestRunPassed, false);
	assert.equal(testRunResult(toolEvents(msgs)[0]), "fail");
});

test("signals: exploring before the first edit is not 'no progress'", () => {
	const msgs = [user("Investigate")];
	for (let i = 0; i < 6; i++) msgs.push(assistantCall("read", { path: `f${i}.py` }), toolResult("contents"));
	assert.equal(extractFeatures(msgs, newMemory(), "continuation", null, Date.now()).turnsWithoutProgress, 0);
});

test("key pool: 429 rotates to the next key, all cooling means exhausted", () => {
	const pool = new KeyPool("google", ["k1", "k2"], [5, 15, 45]);
	const t = 1_000_000;
	assert.equal(pool.pick(t)?.slot, 0);
	pool.onStatus(429, t);
	assert.equal(pool.pick(t)?.slot, 1);
	pool.onStatus(429, t);
	assert.equal(pool.allCoolingDown(t), true);
	assert.equal(pool.pick(t + 6_000)?.slot, 0);
});

test("key pool: 503 twice on one key rotates", () => {
	const pool = new KeyPool("openrouter", ["a", "b"], [5]);
	pool.onStatus(503, 0);
	assert.equal(pool.pick(0)?.slot, 0);
	pool.onStatus(503, 0);
	assert.equal(pool.pick(0)?.slot, 1);
});

test("router end to end: trace has decision + usage records, receipt adds up, no keys leak", () => {
	const dir = tmp();
	const env = { GEMINI_API_KEYS: "SECRET-G1,SECRET-G2", NVIDIA_API_KEY: "SECRET-NV", OPENROUTER_API_KEY: "SECRET-OR" };
	const r = new Router(policy, new RulesEngine(), { session: "s1", traceDir: dir, env });
	const msgs = [user("Fix the bug in parser.py")];
	let t = 1_000_000;

	const first = r.route(msgs, "user", undefined, t);
	assert.equal(first.tier, "B");
	r.onAssistantMessage({ role: "assistant", provider: "openrouter", model: "x", usage: { input: 30_000, cacheRead: 0, cacheWrite: 0, output: 500 }, stopReason: "toolUse" }, (t += 2_000));

	// Two failed commands -> step up to A.
	msgs.push(assistantCall("bash", { command: "make" }), toolResult("exit code 2", true), assistantCall("bash", { command: "make" }), toolResult("exit code 2", true));
	const second = r.route(msgs, "continuation", undefined, (t += 1_000));
	assert.equal(second.tier, "A");
	assert.equal(second.rule, "step-up");
	assert.equal(second.keySlot, "google#1");
	r.onAssistantMessage({ role: "assistant", usage: { input: 31_000, cacheRead: 0, cacheWrite: 0, output: 700 }, stopReason: "toolUse" }, (t += 3_000));

	r.onCompaction("threshold");
	const receipt = r.receipt();
	assert.equal(receipt.calls, 2);
	assert.equal(receipt.switches, 1);
	const expected = (30_000 * 0.05 + 500 * 0.16 + 31_000 * 0.3 + 700 * 2.5) / 1e6;
	assert.equal(receipt.actual_cost_usd, 0);
	assert.ok(Math.abs(receipt.reference_cost_usd.total - expected) < 1e-9);

	const raw = readFileSync(r.trace.path, "utf8");
	assert.ok(!raw.includes("SECRET"), "keys must never reach the trace");
	const lines = raw.trim().split("\n").map((l) => JSON.parse(l));
	const decisions = lines.filter((l) => l.type === "decision");
	assert.equal(decisions.length, 2);
	for (const d of decisions) {
		assert.ok(d.engine.inputs && d.engine.output && d.policy.rule, "decision record has engine in/out and rule");
	}
	assert.ok(decisions[1].estimate.stayUsd > 0 && decisions[1].estimate.switchUsd > 0);
	assert.ok(decisions[1].switch_loses.length >= 2);
	assert.ok(lines.some((l) => l.type === "event" && l.event === "compaction"));
	assert.ok(r.explain().includes("Switched B -> A"));
});

test("router: pinned runs (configurations A and B) never switch", () => {
	const r = new Router(policy, new RulesEngine(), { session: "pin", traceDir: tmp(), pinTier: "B", env: {} });
	const msgs = [user("x"), assistantCall("bash", { command: "make" }), toolResult("exit code 1", true), assistantCall("bash", { command: "make" }), toolResult("exit code 1", true)];
	assert.equal(r.route(msgs, "continuation", undefined, 0).tier, "B");
});

test("B falls back NVIDIA -> OpenRouter free -> OpenRouter paid; only paid costs money", () => {
	const env = { NVIDIA_API_KEY: "nv", OPENROUTER_API_KEY: "or", GEMINI_API_KEY: "g" };
	const r = new Router(policy, new RulesEngine(), { session: "fb", traceDir: tmp(), env });
	const msgs = [user("x")];
	let t = 1_000;
	const a = r.route(msgs, "user", undefined, t);
	assert.equal(a.routeKey, "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b");
	r.onProviderStatus(a.routeKey, 429, "600", t);
	r.onAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: "429" }, t);
	const b = r.route(msgs, "retry", "429 rate limit", (t += 1_000));
	assert.equal(b.routeKey, "openrouter:nvidia/nemotron-3.5-lightning:free");
	assert.equal(b.tier, "B");
	r.onProviderStatus(b.routeKey, 429, "600", t);
	r.onAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: "429" }, t);
	const c = r.route(msgs, "retry", "429 rate limit", (t += 1_000));
	assert.equal(c.routeKey, "openrouter:nvidia/nemotron-3.5-lightning");
	assert.equal(c.paid, true);
	r.onAssistantMessage({ role: "assistant", usage: { input: 10_000, cacheRead: 0, cacheWrite: 0, output: 100 }, stopReason: "stop" }, (t += 500));
	const receipt = r.receipt();
	assert.ok(Math.abs(receipt.actual_cost_usd - (10_000 * 0.05 + 100 * 0.16) / 1e6) < 1e-12);
	assert.equal(receipt.paid_route_calls, 1);
});

test("with paid routes switched off, an exhausted B moves to A instead of paying", () => {
	const p2 = { ...policy, allowPaidRoutes: false };
	const r = new Router(p2, new RulesEngine(), { session: "nopaid", traceDir: tmp(), env: { NVIDIA_API_KEY: "nv", GEMINI_API_KEY: "g" } });
	const first = r.route([user("x")], "user", undefined, 0);
	r.onAssistantMessage({ role: "assistant", usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 10 }, stopReason: "stop" }, 10);
	r.onProviderStatus(first.routeKey, 429, "600", 10);
	const next = r.route([user("x")], "continuation", undefined, 20);
	assert.equal(next.tier, "A");
	assert.equal(next.rule, "error-keys-exhausted");
});

test("gemini compat: foreign tool calls get the documented skip signature; Gemini's own are left alone", async () => {
	const { addGeminiSkipSignatures, GEMINI_SKIP_SIGNATURE } = await import("../src/gemini-compat.ts");
	const payload = {
		contents: [
			{ role: "user", parts: [{ text: "fix it" }] },
			{ role: "model", parts: [{ functionCall: { name: "bash", args: {} } }, { functionCall: { name: "read", args: {} } }] },
			{ role: "user", parts: [{ functionResponse: { name: "bash", response: {} } }] },
			{ role: "model", parts: [{ text: "x" }, { functionCall: { name: "edit", args: {} }, thoughtSignature: "real-sig" }] },
			{ role: "model", parts: [{ text: "plain answer" }] },
		],
		config: { tools: ["unchanged"] },
	};
	const { payload: out, patched } = addGeminiSkipSignatures(payload);
	assert.equal(patched, 1);
	assert.equal(out.contents[1].parts[0].thoughtSignature, GEMINI_SKIP_SIGNATURE);
	assert.equal(out.contents[1].parts[1].thoughtSignature, undefined); // only the first call of the step
	assert.equal(out.contents[3].parts[1].thoughtSignature, "real-sig");
	assert.deepEqual(out.contents[0], payload.contents[0]); // messages' text untouched
	assert.deepEqual(out.config, payload.config); // tools untouched
	assert.equal(payload.contents[1].parts[0].hasOwnProperty("thoughtSignature"), false); // input not mutated
	assert.equal(addGeminiSkipSignatures({ messages: [] }).patched, 0); // non-Gemini payloads pass through
});

test("pinned runs (A and B) use Pi's own effort; Best applies the plugin's effort rule", () => {
	const msgs = [user("x"), assistantCall("bash", { command: "make" }), toolResult("exit code 1", true), assistantCall("bash", { command: "make" }), toolResult("exit code 1", true), assistantCall("bash", { command: "make" }), toolResult("exit code 1", true)];
	for (const pin of ["A", "B"] as const) {
		const r = new Router(policy, new RulesEngine(), { session: `pin${pin}`, traceDir: tmp(), pinTier: pin, env: {} });
		const d = r.route(msgs, "continuation", undefined, 0, "medium");
		assert.equal(d.tier, pin);
		assert.equal(d.effort, "medium"); // Pi's default, not "high" for the trouble signal
		const rec = r.trace.records.find((x: any) => x.type === "decision") as any;
		assert.equal(rec.chosen.effort, "medium");
		assert.match(rec.policy.rule_text, /Pi's own effort \(medium\)/);
	}
	const best = new Router(policy, new RulesEngine(), { session: "best", traceDir: tmp(), env: {} });
	// Best ignores Pi's level and uses the policy's (here the start effort, medium, though Pi says low).
	// The integration test shows Best at "high" on a step-up, against "medium" in pinned A and B.
	assert.equal(best.route(msgs, "user", undefined, 0, "low").effort, policy.start.effort);
});
