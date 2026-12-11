// Replay recorded decisions against a (changed) policy, with no model calls.
//   node --experimental-strip-types scripts/replay.ts policy/policy.yaml traces/*.jsonl
// For every decision record it re-applies the policy to the recorded engine inputs and output,
// and lists the decisions that would now come out differently.

import { readFileSync } from "node:fs";
import { decide, loadPolicy } from "../src/policy.ts";

const [policyPath, ...files] = process.argv.slice(2);
if (!policyPath || !files.length) {
	console.error("usage: replay.ts <policy.yaml> <trace.jsonl>...");
	process.exit(2);
}
const policy = loadPolicy(policyPath);
let total = 0;
let changed = 0;
for (const file of files) {
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		const r = JSON.parse(line);
		if (r.type !== "decision" || r.policy.rule === "pinned") continue;
		total++;
		const d = decide(policy, {
			features: r.engine.inputs,
			advice: r.engine.output,
			routingOff: r.policy.rule === "off-switch",
			currentKeysExhausted: r.policy.rule === "error-keys-exhausted",
		});
		if (d.tier !== r.chosen.tier || d.rule !== r.policy.rule) {
			changed++;
			console.log(`${file} #${r.call_index}: was ${r.chosen.tier} (${r.policy.rule}) -> now ${d.tier} (${d.rule})`);
		}
	}
}
console.log(`${changed} of ${total} decisions change under policy ${policy.version}`);
