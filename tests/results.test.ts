// Fixture test for scripts/build-results.ts and scripts/brier.ts. The fixture is synthetic and
// lives only in a temp folder; it is never written to runs/.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { brier, parseOutcomes, parsePredictions } from "../scripts/brier.ts";
import { heldoutIds, readTask, render, summarize, CONFIGS } from "../scripts/build-results.ts";
import { tmp } from "./helpers.ts";

const HELD = "1. x: https://hub.harborframework.com/tasks/swe-rebench/t1\n2. y: https://hub.harborframework.com/tasks/swe-rebench/t2\n";

function trial(runs: string, config: string, id: string, reward: number, usage: { u: number; c: number; o: number; cost: [number, number, number]; ms: number }[], switches = 0) {
	const dir = join(runs, config, id, "job", "trial-1");
	mkdirSync(join(dir, "agent", "copperline"), { recursive: true });
	writeFileSync(
		join(dir, "result.json"),
		JSON.stringify({
			task_name: id,
			finished_at: "2026-12-12T10:00:00Z",
			verifier_result: { rewards: { reward } },
			agent_execution: { started_at: "2026-12-12T09:50:00Z", finished_at: "2026-12-12T10:00:00Z" },
		}),
	);
	const lines: string[] = [];
	usage.forEach((x, i) => {
		lines.push(JSON.stringify({ type: "decision", decision_id: `d${i}`, switched: i < switches }));
		lines.push(
			JSON.stringify({
				type: "usage", decision_id: `d${i}`, latency_ms: x.ms, actual_cost_usd: 0,
				tokens: { input_uncached: x.u, cache_read: x.c, cache_write: 0, output: x.o },
				reference_cost_usd: { uncached_input: x.cost[0], cached_input: x.cost[1], output: x.cost[2], total: x.cost[0] + x.cost[1] + x.cost[2] },
				estimate_check: { estimated_usd: x.cost[0] + x.cost[1], reported_usd: x.cost[0] + x.cost[1], cache_hit: x.c > 0 },
			}),
		);
	});
	writeFileSync(join(dir, "agent", "copperline", "s.jsonl"), lines.join("\n") + "\n");
}

test("build-results: every figure follows from the runs; cost per passed = total / passed", () => {
	const runs = tmp();
	const u = (ms: number) => ({ u: 1000, c: 3000, o: 100, cost: [0.001, 0.0002, 0.0005] as [number, number, number], ms });
	trial(runs, "A", "t1", 1, [u(1000), u(3000)]);
	trial(runs, "A", "t2", 1, [u(2000)]);
	trial(runs, "B", "t1", 0, [u(500)]);
	trial(runs, "B", "t2", 1, [u(700)]);
	trial(runs, "Best", "t1", 1, [u(800), u(900)], 1);
	// Best/t2 missing on purpose.
	const ids = heldoutIds(HELD);
	assert.deepEqual(ids, ["t1", "t2"]);
	const by = Object.fromEntries(CONFIGS.map((c) => [c, ids.map((id) => readTask(runs, c, id))])) as any;
	const a = summarize("A", by.A);
	assert.equal(a.passed, 2);
	assert.ok(Math.abs(a.perPassed!.total - a.cost.total / 2) < 1e-12);
	assert.ok(Math.abs(a.perPassed!.uncached - a.cost.uncached / 2) < 1e-12);
	assert.equal(a.cacheHitRate, 0.75);
	assert.equal(a.medianLatencyMs, 2000);
	assert.equal(a.medianWallSeconds, 600);
	const best = summarize("Best", by.Best);
	assert.equal(best.switches, 1);
	assert.equal(best.ran, 1);
	const md = render(ids, by, []);
	assert.ok(md.includes("MISSING RUNS (1):** Best / t2"));
	assert.ok(md.includes("## Where Best did worse than A"));
	assert.ok(md.includes("Pass rate:** Best passed 1/2, A passed 2/2"));
	assert.ok(md.includes("## Switch estimates against reported usage"));
});

test("brier: computed from PREDICTIONS.md and FAILURES.md outcomes", () => {
	const preds = parsePredictions("| Incident | P |\n|---|---|\n| Cache hit rate fell to zero | 0.35 |\n| Rate-limit stalls | 0.55 |\n");
	const outcomes = parseOutcomes("# Failures\n## Prediction outcomes\n| Prediction | Happened | Evidence |\n|---|---|---|\n| Cache hit rate fell to zero | 0 | runs/... |\n| Rate-limit stalls | 1 | traces/... |\n");
	const r = brier(preds, outcomes);
	assert.equal(r.unmatched.length, 0);
	assert.ok(Math.abs(r.score - (0.35 ** 2 + 0.45 ** 2) / 2) < 1e-12);
});

test("build-results: tokens reported on a failed call still count as cost, but not as a call", async () => {
	const { appendFileSync } = await import("node:fs");
	const runs = tmp();
	trial(runs, "A", "t1", 1, [{ u: 1000, c: 0, o: 100, cost: [0.001, 0, 0.0005], ms: 1000 }]);
	const f = join(runs, "A", "t1", "job", "trial-1", "agent", "copperline", "s.jsonl");
	appendFileSync(f, JSON.stringify({ type: "usage", decision_id: "dx", error: "429", latency_ms: 50, actual_cost_usd: 0,
		tokens: { input_uncached: 500, cache_read: 0, cache_write: 0, output: 0 },
		reference_cost_usd: { uncached_input: 0.0004, cached_input: 0, output: 0, total: 0.0004 } }) + "\n");
	const r = readTask(runs, "A", "t1");
	assert.equal(r.calls, 1);
	assert.ok(Math.abs(r.cost.total - 0.0019) < 1e-12);
	assert.equal(r.latencies.length, 1);
});

test("export-traces: each decision carries its reported usage and the task outcome", async () => {
	const { joinRecords } = await import("../scripts/export-traces.ts");
	const lines = [
		JSON.stringify({ type: "event", event: "start" }),
		JSON.stringify({ type: "decision", decision_id: "d1", policy: { rule: "start" }, estimate: { stayUsd: 1, switchUsd: 2 } }),
		JSON.stringify({ type: "usage", decision_id: "d1", tokens: { input_uncached: 5, cache_read: 7, cache_write: 0, output: 1 }, reference_cost_usd: { total: 0.1 }, actual_cost_usd: 0, latency_ms: 9 }),
	];
	const out = joinRecords(lines, { task_id: "t1", config: "Best", reward: 1, passed: true, trial: "x" }).map((l) => JSON.parse(l));
	assert.equal(out.length, 2);
	assert.equal(out[1].type, "decision");
	assert.equal(out[1].reported_usage.tokens.cache_read, 7);
	assert.equal(out[1].task_outcome.passed, true);
	assert.equal(out[1].estimate.switchUsd, 2);
});

test("brier: outcomes are found under a numbered heading", () => {
	const o = parseOutcomes("# Failures\n## 4. Prediction outcomes\n| Prediction | Outcome (1/0) | Evidence |\n|---|---|---|\n| Cache zero | 0 | x |\n| Stall | 1 | y |\n");
	assert.equal(o.get("Cache zero"), 0);
	assert.equal(o.get("Stall"), 1);
});
