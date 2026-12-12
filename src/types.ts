// Shared types. No Pi imports here, so the core logic runs and tests under plain Node.

export type Tier = "A" | "B";
export type Effort = "low" | "medium" | "high";

export interface Route {
	provider: string;
	id: string;
	/** True if this route costs real money (never true for free tiers). */
	paid: boolean;
}

export interface ModelSpec {
	tier: Tier;
	label: string;
	/** Routes in order of preference. provider/id below are the first route, for display. */
	routes: Route[];
	provider: string;
	id: string;
	priceChecked: string;
	/** USD per 1M tokens. */
	input: number;
	cachedInput: number;
	cacheWrite: number;
	output: number;
	cacheLifetimeSeconds: number;
	contextWindow: number;
	efforts: Effort[];
}

export interface Floor {
	id: string;
	tier: Tier;
	pathPatterns: string[];
	reason: string;
}

export interface Policy {
	version: string;
	models: Record<Tier, ModelSpec>;
	allowPaidRoutes: boolean;
	start: { tier: Tier; effort: Effort };
	floors: Floor[];
	costCeilingPerTaskUsd: number;
	maxStrongCallsPerTask: number;
	latencyTargetSeconds: number;
	stepUp: {
		failedCommands: number;
		failingTestRuns: number;
		sameFileEdits: number;
		turnsWithoutProgress: number;
		explorationGraceTurns: number;
		engineMinConfidence: number;
		effortOnStepUp: Effort;
	};
	stepDown: { cleanTurnsOnA: number; onlyAtCheapMoments: boolean; engineMinConfidence: number };
	noSwitch: { maxSwitchToStayCostRatio: number; holdCallsAfterSwitch: number };
	preferSwitchWhenCold: { enabled: boolean; engineMinConfidence: number };
	backoffSeconds: number[];
	rateLimitWait: { maxWaits: number; maxDelaySeconds: number; bareWaitSeconds: number[] };
	offSwitchPins: Tier;
	subtasks: {
		startTier: Tier;
		maxSpecTokens: number;
		maxCalls: number;
		maxSeconds: number;
		maxTurnsWithoutProgress: number;
		stopTurnsAfterTestsPass: number;
	};
}

/** Why Pi is making this request (mirrors Pi's ModelRouteReason). */
export type RequestReason = "user" | "continuation" | "retry" | "direct" | "subtask";

/** Everything the engines and the policy may look at. Built from the session, never from the engine. */
export interface SessionFeatures {
	reason: RequestReason;
	callIndex: number;
	/** Estimated tokens in the request that is about to be sent. */
	prefixTokens: number;
	/** Prompt tokens of the previous request (input + cache read), i.e. what a warm cache could hold. */
	lastPromptTokens: number;
	/** Average output tokens of recent calls, used to price the output side. */
	expectedOutputTokens: number;
	secondsSinceLastCall: number | null;
	lastTier: Tier | null;
	compactedSinceLastCall: boolean;
	/** The current tier will be served by a different route (provider) than the last call, so its cache is not there. */
	routeChangedSinceLastCall: boolean;
	failedCommandsRecent: number;
	failingTestRunsInARow: number;
	lastTestRunPassed: boolean | null;
	maxEditsSameFile: number;
	turnsWithoutProgress: number;
	cleanTurnsOnCurrentTier: number;
	touchedPaths: string[];
	/** Paths named in the user's task text. Can only raise a floor, never lower one. */
	pathsInTaskText: string[];
	spentUsd: number;
	/** Calls made since the last switch of tier; null if there has been no switch yet. */
	callsSinceLastSwitch: number | null;
	/** Calls on A so far in this task. */
	strongCallsSoFar: number;
	recentLatencyA: number[];
	/** Error that made Pi retry, if any. */
	retryError: "429" | "503" | "413" | "other" | null;
}

export interface EngineAdvice {
	engine: string;
	tier: Tier;
	effort: Effort;
	confidence: number;
	why: string;
}

/** Every engine implements this. The policy never needs to know which engine it is talking to. */
export interface DecisionEngine {
	readonly name: string;
	suggest(features: SessionFeatures): EngineAdvice;
}

export interface CostEstimate {
	prefixTokens: number;
	cacheWarm: boolean;
	/** USD for the next call if we stay on the current model. */
	stayUsd: number;
	/** USD for the next call if we switch to the other model. */
	switchUsd: number;
	/** Calls after the switch before the switch has paid for itself; null if it never pays. */
	breakEvenCalls: number | null;
	explain: string;
}

export interface PolicyDecision {
	tier: Tier;
	effort: Effort;
	rule: string;
	ruleText: string;
	switched: boolean;
	estimate: CostEstimate | null;
	floorTier: Tier | null;
}
