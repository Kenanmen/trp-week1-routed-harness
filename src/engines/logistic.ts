// Engine 2: a small logistic-regression model over session features. No LLM, no network.
// P(the next call needs the strong model) = sigmoid(bias + sum(weight_i * feature_i)).
// Weights live in logistic-weights.json: hand-set at first (v0), refitted on tuning traces with
// scripts/fit-logistic.ts. The file records which runs the weights came from.

import { readFileSync } from "node:fs";
import type { DecisionEngine, EngineAdvice, SessionFeatures } from "../types.ts";

export interface LogisticWeights {
	version: string;
	source: string;
	bias: number;
	weights: Record<string, number>;
}

/** Feature vector. Each value is scaled to roughly 0..1 so weights are comparable. */
export function featureVector(f: SessionFeatures): Record<string, number> {
	return {
		failed_commands: Math.min(f.failedCommandsRecent, 5) / 5,
		failing_tests: Math.min(f.failingTestRunsInARow, 4) / 4,
		same_file_edits: Math.min(f.maxEditsSameFile, 6) / 6,
		no_progress: Math.min(f.turnsWithoutProgress, 8) / 8,
		tests_passed: f.lastTestRunPassed === true ? 1 : 0,
		prefix_size: Math.min(f.prefixTokens, 200_000) / 200_000,
		call_index: Math.min(f.callIndex, 60) / 60,
	};
}

export class LogisticEngine implements DecisionEngine {
	readonly name: string;
	private w: LogisticWeights;

	constructor(weights: LogisticWeights) {
		this.w = weights;
		this.name = `logistic-${weights.version}`;
	}

	static fromFile(path: string): LogisticEngine {
		return new LogisticEngine(JSON.parse(readFileSync(path, "utf8")));
	}

	probabilityA(f: SessionFeatures): number {
		const x = featureVector(f);
		let z = this.w.bias;
		for (const [k, v] of Object.entries(x)) z += (this.w.weights[k] ?? 0) * v;
		return 1 / (1 + Math.exp(-z));
	}

	suggest(f: SessionFeatures): EngineAdvice {
		const p = this.probabilityA(f);
		const tier = p >= 0.5 ? "A" : "B";
		const effort = p >= 0.8 ? "high" : "medium";
		return {
			engine: this.name,
			tier,
			effort,
			confidence: tier === "A" ? p : 1 - p,
			why: `P(needs strong model) = ${p.toFixed(2)}`,
		};
	}
}
