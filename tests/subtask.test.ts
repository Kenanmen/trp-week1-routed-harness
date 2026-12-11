import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { RulesEngine } from "../src/engines/rules.ts";
import { decide } from "../src/policy.ts";
import { Router } from "../src/router.ts";
import { runChild, subtaskStopReason } from "../src/subtask.ts";
import { features, policy, tmp } from "./helpers.ts";

const L = policy.subtasks;

test("sub-task stop rules: the fusesoc state (744 turns without progress, tests passing) stops", () => {
	assert.equal(L.maxCalls, 80);
	assert.equal(subtaskStopReason(L, { turnsWithoutProgress: 0, lastTestRunPassed: null }, 10, 30), null);
	assert.match(subtaskStopReason(L, { turnsWithoutProgress: 744, lastTestRunPassed: true }, 843, 2985)!, /call cap/);
	assert.match(subtaskStopReason(L, { turnsWithoutProgress: 8, lastTestRunPassed: true }, 20, 60)!, /tests passed/);
	assert.equal(subtaskStopReason(L, { turnsWithoutProgress: 7, lastTestRunPassed: true }, 20, 60), null);
	assert.match(subtaskStopReason(L, { turnsWithoutProgress: 25, lastTestRunPassed: false }, 30, 60)!, /without progress/);
	assert.match(subtaskStopReason(L, { turnsWithoutProgress: 0, lastTestRunPassed: null }, 10, 900)!, /time cap/);
});

const fake = join(import.meta.dirname, "fixtures", "fake-child.mjs");

test("runChild: parent-side call cap stops a sub-task that never ends, and returns a summary + its calls", async () => {
	const r = await runChild("spec", "unused", process.env, process.cwd(), undefined, { maxCalls: 6, maxSeconds: 30 }, { command: process.execPath, args: [fake] });
	assert.equal(r.ok, false);
	assert.match(r.stoppedReason!, /call cap \(6 calls\)/);
	assert.ok(r.calls.length >= 6);
	assert.match(r.text, /The router stopped this sub-task/);
	assert.match(r.text, /working \d+/); // its last message is passed back
});

test("runChild: the child's own stop marker ends it promptly", async () => {
	const r = await runChild("spec", "unused", process.env, process.cwd(), undefined, { maxCalls: 1000, maxSeconds: 30 }, { command: process.execPath, args: [fake, "marker"] });
	assert.match(r.stoppedReason!, /no progress for a while/);
	assert.ok(r.calls.length < 50);
});

test("runChild: wall-clock cap", async () => {
	const r = await runChild("spec", "unused", process.env, process.cwd(), undefined, { maxCalls: 1e9, maxSeconds: 0.3 }, { command: process.execPath, args: [fake] });
	assert.match(r.stoppedReason!, /time cap/);
});

test("sub-task calls count against the parent's spend, strong-call budget and cost ceiling", () => {
	const r = new Router(policy, new RulesEngine(), { session: "parent", traceDir: tmp(), env: {} });
	const call = (provider: string, model: string, input: number, output: number) => ({ provider, model, usage: { input, output, cacheRead: 0, cacheWrite: 0 }, error: false });
	const used = r.addSubtaskUsage(
		[call("google", "gemini-3.5-flash-lite", 1_000_000, 100_000), call("nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b", 1_000_000, 0)],
		"25 turns without progress",
	);
	const A = policy.models.A, B = policy.models.B;
	const expected = (1_000_000 * A.input + 100_000 * A.output + 1_000_000 * B.input) / 1e6;
	assert.ok(Math.abs(used.referenceUsd - expected) < 1e-9);
	assert.equal(used.strongCalls, 1);
	assert.ok(Math.abs(r.mem.spentUsd - expected) < 1e-9);
	assert.equal(r.mem.strongCalls, 1);
	const rec = r.snapshot();
	assert.equal(rec.subtasks.calls, 2);
	assert.equal(rec.subtasks.stopped, 1);
	// Once the sub-task pushed spend over the ceiling, a step-up in the parent is refused.
	r.addSubtaskUsage([call("google", "gemini-3.5-flash-lite", 0, 400_000)], null);
	assert.ok(r.mem.spentUsd >= policy.costCeilingPerTaskUsd);
	const d = decide(policy, { features: features({ failedCommandsRecent: 3, spentUsd: r.mem.spentUsd }), advice: { tier: "A", confidence: 0.9, reasons: [] } as any, routingOff: false, currentKeysExhausted: false });
	assert.equal(d.tier, "B");
	assert.equal(d.rule, "cost-ceiling");
});

test("a sub-task starts with the parent's spend; snapshot() adds no record to the trace", () => {
	const r = new Router(policy, new RulesEngine(), { session: "child", traceDir: tmp(), level: "subtask", env: {} });
	r.seedFromParent(0.4, 12);
	assert.equal(r.mem.spentUsd, 0.4);
	assert.equal(r.mem.strongCalls, 12);
	const before = r.trace.records.length;
	r.snapshot();
	assert.equal(r.trace.records.length, before);
});
