// Engine 1: hand-written rules over session features. No LLM, no network.

import type { DecisionEngine, EngineAdvice, SessionFeatures } from "../types.ts";

export class RulesEngine implements DecisionEngine {
	readonly name = "rules-v1";

	suggest(f: SessionFeatures): EngineAdvice {
		const trouble: string[] = [];
		if (f.failedCommandsRecent >= 1) trouble.push(`${f.failedCommandsRecent} failed command(s)`);
		if (f.failingTestRunsInARow >= 1) trouble.push(`${f.failingTestRunsInARow} failing test run(s)`);
		if (f.maxEditsSameFile >= 2) trouble.push(`same file edited ${f.maxEditsSameFile}x`);
		if (f.turnsWithoutProgress >= 3) trouble.push(`${f.turnsWithoutProgress} turns without progress`);

		if (trouble.length >= 2) {
			return { engine: this.name, tier: "A", effort: "high", confidence: 0.85, why: trouble.join(", ") };
		}
		if (trouble.length === 1) {
			return { engine: this.name, tier: "A", effort: "medium", confidence: 0.6, why: trouble[0] };
		}
		if (f.lastTestRunPassed === true) {
			return { engine: this.name, tier: "B", effort: "medium", confidence: 0.85, why: "tests pass, routine work" };
		}
		return { engine: this.name, tier: "B", effort: "medium", confidence: 0.75, why: "no trouble signals" };
	}
}
