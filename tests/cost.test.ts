import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateStayVsSwitch, isCacheWarm } from "../src/cost.ts";
import { features, policy } from "./helpers.ts";

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("60K warm prefix on B: stay vs switch to A, worked by hand", () => {
	const e = estimateStayVsSwitch(features({ prefixTokens: 60_000, lastPromptTokens: 60_000, expectedOutputTokens: 1_000 }), "B", policy.models);
	// stay on B: 60,000 cached x $0.01/M + 1,000 out x $0.16/M = 0.0006 + 0.00016
	close(e.stayUsd, 0.00076);
	// switch to A: 60,000 x $0.30/M (cold, write = input) + 1,000 x $2.50/M = 0.018 + 0.0025
	close(e.switchUsd, 0.0205);
	assert.equal(e.cacheWarm, true);
	assert.equal(e.breakEvenCalls, null); // A is dearer per call, so a step-up never pays on cost alone
});

test("step-down from warm A to B is cheaper even on the first call", () => {
	const e = estimateStayVsSwitch(features({ lastTier: "A", prefixTokens: 60_000, lastPromptTokens: 60_000, expectedOutputTokens: 1_000 }), "A", policy.models);
	// stay on A: 60,000 x 0.03 + 1,000 x 2.50 = 0.0018 + 0.0025
	close(e.stayUsd, 0.0043);
	// switch to B: 60,000 x 0.05 + 1,000 x 0.16 = 0.003 + 0.00016
	close(e.switchUsd, 0.00316);
	assert.equal(e.breakEvenCalls, 0);
});

test("cache counts as cold after the lifetime, after compaction, or on another model", () => {
	const A = policy.models.A;
	assert.equal(isCacheWarm(features({ lastTier: "A", secondsSinceLastCall: 10 }), "A", A), true);
	assert.equal(isCacheWarm(features({ lastTier: "A", secondsSinceLastCall: 301 }), "A", A), false);
	assert.equal(isCacheWarm(features({ lastTier: "A", compactedSinceLastCall: true }), "A", A), false);
	assert.equal(isCacheWarm(features({ lastTier: "B" }), "A", A), false);
	assert.equal(isCacheWarm(features({ lastTier: "A", routeChangedSinceLastCall: true }), "A", A), false);
});

test("cold cache: staying costs full input price, so switching is cheap by comparison", () => {
	const e = estimateStayVsSwitch(features({ secondsSinceLastCall: 1_000 }), "B", policy.models);
	assert.equal(e.cacheWarm, false);
	close(e.stayUsd, (60_000 * 0.05 + 1_000 * 0.16) / 1e6);
});
