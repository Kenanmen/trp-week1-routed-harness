// Writes traces/<config>/<task-id>/<session>.jsonl from the Harbor run folders: one record per routing
// decision, with the engine's inputs and output, the policy rule that fired, the stay and switch
// estimates (all from the plugin's decision record), the usage the provider reported for that call
// (the plugin's usage record, matched by decision_id) and the task's outcome (Harbor's verifier result).
// The plugin cannot know the outcome while it runs, so it is joined here, after the run.
// Events, sub-task usage and receipts are copied alongside, unchanged.
//
//   node --experimental-strip-types scripts/export-traces.ts [runs-dir=runs] [heldout=HELDOUT.md] [out=traces]
//
// Reads the same trial as scripts/build-results.ts (the latest finished trial per config and task).

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CONFIGS, heldoutIds, walk } from "./build-results.ts";
import { pathToFileURL } from "node:url";

export function joinRecords(lines: string[], outcome: { task_id: string; config: string; reward: number | null; passed: boolean | null; trial: string }): string[] {
	const recs = lines.filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
	const usageById = new Map<string, any>();
	for (const r of recs) if (r.type === "usage") usageById.set(r.decision_id, r);
	const out: string[] = [];
	for (const r of recs) {
		if (r.type === "decision") {
			const u = usageById.get(r.decision_id) ?? null;
			out.push(JSON.stringify({ ...r, reported_usage: u ? { tokens: u.tokens, reference_cost_usd: u.reference_cost_usd, actual_cost_usd: u.actual_cost_usd, latency_ms: u.latency_ms, stop_reason: u.stop_reason, error: u.error ?? null, estimate_check: u.estimate_check } : null, task_outcome: outcome }));
		} else if (r.type !== "usage") {
			out.push(JSON.stringify(r)); // events, sub-task usage, receipt records
		}
	}
	return out;
}

function main(): void {
	const [runsDir = "runs", heldout = "HELDOUT.md", outDir = "traces"] = process.argv.slice(2);
	const ids = heldoutIds(readFileSync(heldout, "utf8"));
	let files = 0;
	let decisions = 0;
	for (const config of CONFIGS) {
		for (const id of ids) {
			const results = walk(join(runsDir, config, id), (f) => f === "result.json")
				.map((p) => ({ p, r: JSON.parse(readFileSync(p, "utf8")) }))
				.filter(({ r }) => r && typeof r === "object" && "task_name" in r)
				.sort((a, b) => Date.parse(a.r.finished_at ?? 0) - Date.parse(b.r.finished_at ?? 0));
			if (!results.length) continue;
			const { p, r } = results[results.length - 1];
			const trialDir = p.slice(0, p.lastIndexOf("/"));
			const rewards = r.verifier_result?.rewards ?? null;
			const reward = rewards ? Number(rewards.reward ?? Math.max(...Object.values(rewards).map(Number))) : null;
			const outcome = { task_id: id, config, reward, passed: reward === null ? null : reward >= 1, trial: trialDir };
			const dest = join(outDir, config, id);
			mkdirSync(dest, { recursive: true });
			for (const f of walk(join(trialDir, "agent"), (n) => n.endsWith(".jsonl"))) {
				const joined = joinRecords(readFileSync(f, "utf8").split("\n"), outcome);
				writeFileSync(join(dest, basename(f)), joined.join("\n") + "\n");
				files++;
				decisions += joined.filter((l) => l.includes('"type":"decision"')).length;
			}
			for (const f of walk(join(trialDir, "agent"), (n) => n.includes(".receipt."))) copyFileSync(f, join(dest, basename(f)));
		}
	}
	console.log(`wrote ${files} trace files, ${decisions} decision records, to ${outDir}/<config>/<task-id>/`);
	if (!existsSync(outDir)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
