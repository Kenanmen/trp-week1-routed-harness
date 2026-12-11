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
	const env = { GEMINI_API_KEYS: "SECRET-G1,SECRET-G2", OPENROUTER_API_KEY: "SECRET-OR" };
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
	const expected = (30_000 * 0.25 + 500 * 2.0 + 31_000 * 1.5 + 700 * 7.5) / 1e6;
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
