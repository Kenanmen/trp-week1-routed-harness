// Builds RESULTS.md from the Harbor run folders and the router's decision records. Nothing else.
//   node --experimental-strip-types scripts/build-results.ts [runs-dir=runs] [heldout=HELDOUT.md] [out=RESULTS.md]
//
// Layout read (written by scripts/run-harbor.sh):
//   runs/<A|B|Best>/<task-id>/<job>/<trial>/result.json      Harbor TrialResult (reward, timings)
//   runs/<A|B|Best>/<task-id>/<job>/<trial>/agent/copperline/*.jsonl   decision + usage records
//
// Definitions (each figure is computed exactly this way):
//   passed              = trials whose verifier reward is >= 1
//   cost (reference)    = sum over usage records of reported tokens x policy prices, split into
//                         uncached input, cached input (cache read + write) and output
//   cost per passed task= total cost / passed (each split part divided by the same number)
//   cache hit rate      = cache-read tokens / (uncached + cache-read + cache-write tokens)
//   median latency/call = median of usage.latency_ms over all calls of the configuration
//   wall time per task  = Harbor agent_execution finished_at - started_at
//   switches            = decision records with switched = true

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const CONFIGS = ["A", "B", "Best"] as const;
type Config = (typeof CONFIGS)[number];

export interface TaskRun {
	config: Config;
	id: string;
	found: boolean;
	trials: number;
	passed: boolean | null;
	reward: number | null;
	wallSeconds: number | null;
	calls: number;
	switches: number;
	tokens: { uncached: number; cacheRead: number; cacheWrite: number; output: number };
	cost: { uncached: number; cached: number; output: number; total: number };
	actualUsd: number;
	latencies: number[];
	estimatePairs: { estimated: number; reported: number; switched: boolean }[];
	error: string | null;
}

export function heldoutIds(text: string): string[] {
	const ids = [...text.matchAll(/hub\.harborframework\.com\/tasks\/[A-Za-z0-9._-]+\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]);
	return [...new Set(ids)];
}

export function walk(dir: string, name: (f: string) => boolean, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const e of readdirSync(dir)) {
		const p = join(dir, e);
		if (statSync(p).isDirectory()) walk(p, name, out);
		else if (name(e)) out.push(p);
	}
	return out;
}

function secondsBetween(t: any): number | null {
	if (!t?.started_at || !t?.finished_at) return null;
	return (Date.parse(t.finished_at) - Date.parse(t.started_at)) / 1000;
}

export function readTask(runsDir: string, config: Config, id: string): TaskRun {
	const run: TaskRun = {
		config, id, found: false, trials: 0, passed: null, reward: null, wallSeconds: null, calls: 0, switches: 0,
		tokens: { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
		cost: { uncached: 0, cached: 0, output: 0, total: 0 }, actualUsd: 0, latencies: [], estimatePairs: [], error: null,
	};
	const results = walk(join(runsDir, config, id), (f) => f === "result.json" || f === "results.json")
		.map((p) => ({ p, r: JSON.parse(readFileSync(p, "utf8")) }))
		.filter(({ r }) => r && typeof r === "object" && "task_name" in r);
	if (!results.length) return run;
	// If a task was run more than once, the latest finished trial counts; the count is reported.
	results.sort((a, b) => Date.parse(a.r.finished_at ?? 0) - Date.parse(b.r.finished_at ?? 0));
	const { p, r } = results[results.length - 1];
	run.found = true;
	run.trials = results.length;
	const rewards = r.verifier_result?.rewards ?? null;
	const reward = rewards ? Number(rewards.reward ?? Math.max(...Object.values(rewards).map(Number))) : null;
	run.reward = reward;
	run.passed = reward !== null && reward >= 1;
	run.wallSeconds = secondsBetween(r.agent_execution);
	run.error = r.exception_info ? String(r.exception_info.exception_type ?? "exception") : null;

	const trialDir = p.slice(0, p.lastIndexOf("/"));
	for (const f of walk(join(trialDir, "agent"), (n) => n.endsWith(".jsonl"))) {
		for (const line of readFileSync(f, "utf8").split("\n")) {
			if (!line.trim()) continue;
			let rec: any;
			try {
				rec = JSON.parse(line);
			} catch {
				continue;
			}
			if (rec.type === "decision" && rec.switched) run.switches++;
			// Cost and tokens count every usage record, failed calls included: a call that errored after
			// the provider reported tokens was still billed (the receipt leaves these out; FAILURES.md).
			// Calls and latency count successful calls only.
			if (rec.type === "usage" && !rec.error) {
				run.calls++;
				run.latencies.push(rec.latency_ms);
			}
			if (rec.type === "usage") {
				run.tokens.uncached += rec.tokens.input_uncached;
				run.tokens.cacheRead += rec.tokens.cache_read;
				run.tokens.cacheWrite += rec.tokens.cache_write;
				run.tokens.output += rec.tokens.output;
				run.cost.uncached += rec.reference_cost_usd.uncached_input;
				run.cost.cached += rec.reference_cost_usd.cached_input;
				run.cost.output += rec.reference_cost_usd.output;
				run.cost.total += rec.reference_cost_usd.total;
				run.actualUsd += rec.actual_cost_usd ?? 0;
			}
		}
	}
	// Pair each decision's estimate with its usage record (same decision_id).
	const decisions = new Map<string, any>();
	const usage: any[] = [];
	for (const f of walk(join(trialDir, "agent"), (n) => n.endsWith(".jsonl"))) {
		for (const line of readFileSync(f, "utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				const rec = JSON.parse(line);
				if (rec.type === "decision") decisions.set(rec.decision_id, rec);
				if (rec.type === "usage" && !rec.error && rec.estimate_check?.estimated_usd != null) usage.push(rec);
			} catch {
				/* skip */
			}
		}
	}
	for (const u of usage) {
		const d = decisions.get(u.decision_id);
		run.estimatePairs.push({ estimated: u.estimate_check.estimated_usd, reported: u.estimate_check.reported_usd, switched: Boolean(d?.switched) });
	}
	return run;
}

export function median(xs: number[]): number | null {
	if (!xs.length) return null;
	const s = [...xs].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export interface ConfigSummary {
	config: Config;
	tasks: number;
	ran: number;
	passed: number;
	cost: { uncached: number; cached: number; output: number; total: number };
	perPassed: { uncached: number; cached: number; output: number; total: number } | null;
	actualUsd: number;
	cacheHitRate: number | null;
	medianLatencyMs: number | null;
	medianWallSeconds: number | null;
	totalWallSeconds: number;
	switches: number;
	calls: number;
}

export function summarize(config: Config, runs: TaskRun[]): ConfigSummary {
	const ran = runs.filter((r) => r.found);
	const passed = ran.filter((r) => r.passed).length;
	const cost = { uncached: 0, cached: 0, output: 0, total: 0 };
	const tok = { uncached: 0, cacheRead: 0, cacheWrite: 0 };
	let actual = 0;
	for (const r of ran) {
		cost.uncached += r.cost.uncached;
		cost.cached += r.cost.cached;
		cost.output += r.cost.output;
		cost.total += r.cost.total;
		tok.uncached += r.tokens.uncached;
		tok.cacheRead += r.tokens.cacheRead;
		tok.cacheWrite += r.tokens.cacheWrite;
		actual += r.actualUsd;
	}
	const prompt = tok.uncached + tok.cacheRead + tok.cacheWrite;
	const walls = ran.map((r) => r.wallSeconds).filter((x): x is number => x !== null);
	return {
		config,
		tasks: runs.length,
		ran: ran.length,
		passed,
		cost,
		perPassed: passed ? { uncached: cost.uncached / passed, cached: cost.cached / passed, output: cost.output / passed, total: cost.total / passed } : null,
		actualUsd: actual,
		cacheHitRate: prompt ? tok.cacheRead / prompt : null,
		medianLatencyMs: median(ran.flatMap((r) => r.latencies)),
		medianWallSeconds: median(walls),
		totalWallSeconds: walls.reduce((a, b) => a + b, 0),
		switches: ran.reduce((a, r) => a + r.switches, 0),
		calls: ran.reduce((a, r) => a + r.calls, 0),
	};
}

const usd = (x: number) => `$${x.toFixed(4)}`;
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const sec = (x: number | null) => (x === null ? "n/a" : `${x.toFixed(1)} s`);

export function render(ids: string[], byConfig: Record<Config, TaskRun[]>, extraDirs: string[]): string {
	const sums = CONFIGS.map((c) => summarize(c, byConfig[c]));
	const missing = CONFIGS.flatMap((c) => byConfig[c].filter((r) => !r.found).map((r) => `${c} / ${r.id}`));
	const L: string[] = [];
	L.push("# Results");
	L.push("");
	L.push("Generated by `scripts/build-results.ts` from `runs/` (Harbor results) and the decision records under each trial's `agent/copperline/`. Do not edit by hand; rerun the script.");
	L.push("");
	L.push(`Held-out tasks: ${ids.length} (from HELDOUT.md). Configurations: A (pinned strong), B (pinned cheap), Best (router).`);
	L.push("Costs are reference costs: the provider-reported tokens priced at the published paid rates in `policy/policy.yaml`, including tokens reported on calls that then failed. Actual spend is shown separately (free routes cost $0).");
	if (missing.length) L.push(`\n**MISSING RUNS (${missing.length}):** ${missing.join(", ")}. These count as not passed and add no cost.`);
	if (extraDirs.length) L.push(`\n**Ignored folders not in HELDOUT.md:** ${extraDirs.join(", ")}.`);
	L.push("");
	L.push("## Summary by configuration");
	L.push("");
	L.push("| Config | Passed | Total cost | Cost per passed task: uncached in | cached in | output | total | Actual spend | Cache hit rate | Median latency per LLM call | Median wall time per task | Switches | LLM calls |");
	L.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
	for (const s of sums) {
		const pp = s.perPassed;
		L.push(
			`| ${s.config} | ${s.passed}/${s.tasks} | ${usd(s.cost.total)} | ${pp ? usd(pp.uncached) : "n/a (0 passed)"} | ${pp ? usd(pp.cached) : "n/a"} | ${pp ? usd(pp.output) : "n/a"} | ${pp ? usd(pp.total) : "n/a"} | ${usd(s.actualUsd)} | ${pct(s.cacheHitRate)} | ${s.medianLatencyMs === null ? "n/a" : `${(s.medianLatencyMs / 1000).toFixed(2)} s`} | ${sec(s.medianWallSeconds)} | ${s.switches} | ${s.calls} |`,
		);
	}
	L.push("");
	L.push("Cost per passed task = total cost / tasks passed, for each part separately.");
	L.push("");
	L.push("## Per task");
	L.push("");
	L.push("| Task | Config | Passed | Reward | Uncached in | Cached in | Output | Total cost | Cache hit rate | Median latency per call | Wall time | Switches | Calls | Trials |");
	L.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
	for (const id of ids) {
		for (const c of CONFIGS) {
			const r = byConfig[c].find((x) => x.id === id)!;
			if (!r.found) {
				L.push(`| ${id} | ${c} | MISSING | | | | | | | | | | | 0 |`);
				continue;
			}
			const prompt = r.tokens.uncached + r.tokens.cacheRead + r.tokens.cacheWrite;
			const ml = median(r.latencies);
			L.push(
				`| ${id} | ${c} | ${r.passed ? "yes" : "no"}${r.error ? ` (${r.error})` : ""} | ${r.reward ?? "n/a"} | ${usd(r.cost.uncached)} | ${usd(r.cost.cached)} | ${usd(r.cost.output)} | ${usd(r.cost.total)} | ${pct(prompt ? r.tokens.cacheRead / prompt : null)} | ${ml === null ? "n/a" : `${(ml / 1000).toFixed(2)} s`} | ${sec(r.wallSeconds)} | ${r.switches} | ${r.calls} | ${r.trials} |`,
			);
		}
	}
	L.push("");
	L.push("## Where Best did worse than A");
	L.push("");
	const [a, , best] = sums;
	const worse: string[] = [];
	for (const id of ids) {
		const ra = byConfig.A.find((x) => x.id === id)!;
		const rb = byConfig.Best.find((x) => x.id === id)!;
		if (ra.passed && !rb.passed) worse.push(`- **${id}:** A passed and Best failed.`);
		else if (ra.passed && rb.passed && rb.cost.total > ra.cost.total) worse.push(`- **${id}:** both passed, but Best cost more (${usd(rb.cost.total)} vs ${usd(ra.cost.total)}).`);
		if (ra.wallSeconds !== null && rb.wallSeconds !== null && rb.wallSeconds > ra.wallSeconds) worse.push(`- **${id}:** Best took longer (${sec(rb.wallSeconds)} vs ${sec(ra.wallSeconds)}).`);
	}
	if (best.passed < a.passed) worse.unshift(`- **Pass rate:** Best passed ${best.passed}/${best.tasks}, A passed ${a.passed}/${a.tasks}.`);
	if (a.perPassed && best.perPassed && best.perPassed.total > a.perPassed.total) worse.unshift(`- **Cost per passed task:** Best ${usd(best.perPassed.total)} vs A ${usd(a.perPassed.total)}.`);
	if (a.medianLatencyMs !== null && best.medianLatencyMs !== null && best.medianLatencyMs > a.medianLatencyMs) worse.push(`- **Median latency per call:** Best ${(best.medianLatencyMs / 1000).toFixed(2)} s vs A ${(a.medianLatencyMs / 1000).toFixed(2)} s.`);
	L.push(worse.length ? worse.join("\n") : "On these runs Best was not worse than A on pass/fail, cost per passed task, latency or wall time.");
	L.push("");
	L.push(`With ${ids.length} tasks, one task is ${(100 / Math.max(ids.length, 1)).toFixed(0)} points of pass rate: a difference of one task is within run-to-run noise and is not evidence that routing changed quality.`);
	L.push("");
	L.push("## Switch estimates against reported usage");
	L.push("");
	L.push("For every routed call the router estimated the input-side cost before the call (stay or switch, `estimate` in the decision record); the provider then reported the tokens actually billed (`estimate_check` in the usage record).");
	L.push("");
	L.push("| Config | Calls compared | Mean estimate | Mean reported | Mean absolute error | Switch calls: mean estimate | Switch calls: mean reported |");
	L.push("|---|---|---|---|---|---|---|");
	for (const c of CONFIGS) {
		const pairs = byConfig[c].flatMap((r) => r.estimatePairs);
		if (!pairs.length) {
			L.push(`| ${c} | 0 | n/a | n/a | n/a | n/a | n/a |`);
			continue;
		}
		const mean = (xs: number[]) => xs.reduce((x, y) => x + y, 0) / xs.length;
		const sw = pairs.filter((p) => p.switched);
		L.push(
			`| ${c} | ${pairs.length} | ${usd(mean(pairs.map((p) => p.estimated)))} | ${usd(mean(pairs.map((p) => p.reported)))} | ${usd(mean(pairs.map((p) => Math.abs(p.estimated - p.reported))))} | ${sw.length ? usd(mean(sw.map((p) => p.estimated))) : "n/a"} | ${sw.length ? usd(mean(sw.map((p) => p.reported))) : "n/a"} |`,
		);
	}
	L.push("");
	L.push("Drift explanation: _to be written from the traces after the runs (for example, cache hits the provider did not report, or a cache lifetime shorter than the 300 s assumed)._");
	L.push("");
	return L.join("\n");
}

function main(): void {
	const [runsDir = "runs", heldout = "HELDOUT.md", out = "RESULTS.md"] = process.argv.slice(2);
	const ids = heldoutIds(readFileSync(heldout, "utf8"));
	if (!ids.length) throw new Error(`no task ids found in ${heldout}`);
	const byConfig = Object.fromEntries(CONFIGS.map((c) => [c, ids.map((id) => readTask(runsDir, c, id))])) as Record<Config, TaskRun[]>;
	const extra = CONFIGS.flatMap((c) =>
		existsSync(join(runsDir, c)) ? readdirSync(join(runsDir, c)).filter((d) => !ids.includes(d) && !d.startsWith(".")).map((d) => `${c}/${d}`) : [],
	);
	writeFileSync(out, render(ids, byConfig, extra));
	const missing = CONFIGS.flatMap((c) => byConfig[c].filter((r) => !r.found)).length;
	console.log(`wrote ${out}: ${ids.length} tasks x 3 configs, ${missing} missing`);
	if (missing) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
