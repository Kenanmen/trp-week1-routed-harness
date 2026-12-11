// Engine registry. The policy only sees the DecisionEngine interface; swapping engines is a
// one-word change (COPPERLINE_ENGINE=rules|logistic) and never touches the policy.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DecisionEngine } from "../types.ts";
import { LogisticEngine } from "./logistic.ts";
import { RulesEngine } from "./rules.ts";

const here = dirname(fileURLToPath(import.meta.url));

export const ENGINE_NAMES = ["rules", "logistic"] as const;

export function makeEngine(name: string | undefined): DecisionEngine {
	switch (name ?? "rules") {
		case "rules":
			return new RulesEngine();
		case "logistic":
			return LogisticEngine.fromFile(process.env.COPPERLINE_LOGISTIC_WEIGHTS ?? join(here, "logistic-weights.json"));
		default:
			throw new Error(`Unknown engine "${name}". Use one of: ${ENGINE_NAMES.join(", ")}`);
	}
}
