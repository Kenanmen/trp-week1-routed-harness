// Brier score of PREDICTIONS.md against the outcomes recorded in FAILURES.md.
//   node --experimental-strip-types scripts/brier.ts [PREDICTIONS.md] [FAILURES.md]
//
// PREDICTIONS.md: a table whose rows are `| <prediction name> | <probability 0..1> |`.
// FAILURES.md:    a table under "## Prediction outcomes" whose rows are
//                 `| <prediction name, exactly as in PREDICTIONS.md> | <1 happened / 0 did not> | <evidence> |`.
// Brier = mean over predictions of (probability - outcome)^2. 0.25 is the score of answering 0.5 everywhere.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function parsePredictions(text: string): Map<string, number> {
	const out = new Map<string, number>();
	for (const line of text.split("\n")) {
		const m = line.match(/^\|\s*([^|]+?)\s*\|\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*\|/);
		if (m) out.set(m[1], Number(m[2]));
	}
	return out;
}

export function parseOutcomes(text: string): Map<string, 0 | 1> {
	const out = new Map<string, 0 | 1>();
	// The heading may be numbered, e.g. "## 4. Prediction outcomes".
	const start = text.search(/^##\s*(?:\d+\.\s*)?Prediction outcomes/m);
	if (start < 0) return out;
	for (const line of text.slice(start).split("\n")) {
		const m = line.match(/^\|\s*([^|]+?)\s*\|\s*([01])\s*\|/);
		if (m) out.set(m[1], Number(m[2]) as 0 | 1);
	}
	return out;
}

export function brier(preds: Map<string, number>, outcomes: Map<string, 0 | 1>): { score: number; rows: { name: string; p: number; o: 0 | 1; sq: number }[]; unmatched: string[] } {
	const rows: { name: string; p: number; o: 0 | 1; sq: number }[] = [];
	const unmatched: string[] = [];
	for (const [name, p] of preds) {
		const o = outcomes.get(name);
		if (o === undefined) {
			unmatched.push(name);
			continue;
		}
		rows.push({ name, p, o, sq: (p - o) ** 2 });
	}
	const score = rows.length ? rows.reduce((a, r) => a + r.sq, 0) / rows.length : Number.NaN;
	return { score, rows, unmatched };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [pf = "PREDICTIONS.md", ff = "FAILURES.md"] = process.argv.slice(2);
	const res = brier(parsePredictions(readFileSync(pf, "utf8")), parseOutcomes(readFileSync(ff, "utf8")));
	for (const r of res.rows) console.log(`${r.name}: p=${r.p} outcome=${r.o} (p-o)^2=${r.sq.toFixed(4)}`);
	if (res.unmatched.length) console.log(`NO OUTCOME RECORDED for: ${res.unmatched.join("; ")}`);
	console.log(`Brier score: ${res.score.toFixed(4)} over ${res.rows.length} predictions (0.25 = always answering 0.5)`);
	if (res.unmatched.length) process.exitCode = 1;
}
