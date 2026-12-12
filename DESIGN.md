# Design

Pi 1.8.0 (`@earendil-works/pi-coding-agent`), Harbor 0.28.0, Harbor's Pi adapter extended by `harbor_adapter/copperline_pi.py`. Model pool changed on 11 December 2026 to Gemini 3.5 Flash-Lite (A) and Nemotron 3.5 Lightning (B, NVIDIA first, then OpenRouter). Status: built and tested offline (unit tests and real Pi against a mock provider). Not yet run against the real providers.

## How a call is routed
The plugin registers a virtual model, `copperline/auto`. Pi calls its `route()` before **every** LLM request, and the router answers with a physical model and a thinking level. No Pi code is patched, and the request body is never rewritten.

```
Pi request ─► features (signals.ts) ─► engine.suggest() ─► policy.decide() ─► model + effort + key
                                         (advice only)       (floors last)        │
     trace: decision record ◄───────────────────────────────────────────────────┘
     Pi message_end ─► usage record (provider-reported tokens, latency, reference cost)
     agent_settled  ─► receipt record + receipt text
```

## Engines and their shared interface
`DecisionEngine.suggest(features) → {tier, effort, confidence, why}` (`src/types.ts`). Two engines, chosen with `COPPERLINE_ENGINE`, and neither uses an LLM, so neither spends quota:
- **rules** (`src/engines/rules.ts`): counts trouble signals. With 2 or more signals it suggests A at 0.85 confidence, with 1 signal it suggests A at 0.60, and otherwise it suggests B.
- **logistic** (`src/engines/logistic.ts`): sigmoid over 7 scaled session features. The weights are in `logistic-weights.json` (v0 is hand-set and will be refitted on tuning traces).

The policy (`src/policy.ts`) takes the engine's advice as input and never needs to know which engine produced it. The floor check runs inside `finish()`, after every other rule, so no engine answer can go below a floor. Tests: `tests/policy.test.ts`.

## Levels of routing and the context each one receives
| Level | When it decides | Context the model receives | What it costs |
|---|---|---|---|
| Per call | Before every LLM request in the session | Pi's own context, unchanged: system prompt, tools, full history or Pi's compaction summary | A switch loses the warm cache (see below) |
| Sub-task | When the agent calls the `subtask` tool (`extension/index.ts`, `src/subtask.ts`) | Only a written spec, built by `buildSpec()`, of at most 4,000 tokens. This is the one place the plugin assembles context | A fresh child Pi process with a cold cache, which is a cheap moment to choose a model. The child routes per call as well |

**What the spec holds and why.** The child cannot see the parent's history, so the spec holds four parts:
- **Goal:** what to do.
- **What the parent already found:** so the child does not spend calls rediscovering it.
- **Files involved:** these steer the child to the right code. The floor check also reads them, so a sub-task on `payments/` still gets A.
- **Done when:** so the child knows when to stop and report.

The spec is written to the trace as a `subtask-spec` event.

**How a sub-task ends (1.5.0).** On fusesoc, a sub-task looped for 843 calls (744 turns without progress, tests already passing) until Harbor killed the agent at 3,000 s. Now the child checks before each call (`subtaskStopReason()`):
- 80 calls;
- 900 s;
- 25 turns without progress;
- or tests passed and nothing changed for 8 turns.

When one is hit, it prints a stop marker. The parent stops the process and hands its own model the child's last message, the reason, and a note to check the working tree. The parent also has its own backstop: 85 calls or 960 s. The child starts with the parent's spend and strong calls, and its calls are added back afterwards (`subtask_usage` record), so the $1 ceiling and the 40-call A budget cover the whole task. The receipt is rewritten after every call and on SIGTERM, so a killed run still has one.

**Where the plugin touches the outgoing request.** Two places. `before_provider_headers` sets the API-key header of the chosen key, and `route()` sets the same key in the process environment. `before_provider_request` adds Gemini's documented skip value to the thought-signature field of earlier tool calls that came from another model (see "What each switch loses"); it acts only on Gemini-format payloads and changes nothing else. Neither changes the message text, the system prompt or the tool list. There is no `context` or `context_with_system` handler. Outside sub-tasks, Pi's context is untouched.

## Stability and effort
- **Hold:** after a switch, softer reasons to switch again wait for 3 calls (`hold`). Trouble signals, floors, errors and context fit are not held back.
- **Strong-call budget:** at most 40 calls on A per task (`strong-call-budget`).
- **Effort:** effort is set on every call, separately from the model. Effort is high while a trouble signal lasts and medium once it clears. Each decision record notes `effort_changed`.

## Switch-cost model (`src/cost.ts`)
`estimateStayVsSwitch()` is called inside `decide()` (`src/policy.ts`), which runs in `Router.route()` *before* the model is returned to Pi, so every estimate exists before the switch it prices. `isCacheWarm()` decides cache state. The cache counts as warm only if all of these hold: the last call was on the same model, the gap is shorter than the cache lifetime (300 s, an assumption checked against logs), no compaction has happened since, the call stays on the same route, and the last prompt size is known.
- stay = cached tokens × cached price + uncached tokens × input price + expected output × output price
- switch = whole prefix × the new model's cache-write price + expected output × output price
- break-even calls = (switch − stay) ÷ (steady cost per call on the old model − steady cost per call on the new one)

Prefix size is the last reported prompt + output, plus about 4 characters per token for the messages that came after it. Every decision logs `stayUsd`, `switchUsd` and `breakEvenCalls`. Every usage record logs the reported cached and uncached tokens and compares them with the estimate (`estimate_check`).

**When a switch pays** (60K-token warm prefix; numbers from `estimateStayVsSwitch()` with the 1.3.0 prices):

| Situation | Stay | Switch | Break-even |
|---|---|---|---|
| On B, step up to A, 1K tokens out | $0.00076 | $0.0205 (27x) | never on cost: a step-up is bought for quality, only on a trouble signal or a floor |
| On B, cache cold after an idle gap | $0.00316 | $0.0205 (6.5x) | never on cost, but the cache loss is gone, so a cold moment is the cheapest time to step up |
| On A, step down to B, 1K tokens out | $0.0043 | $0.00316 | immediately (0 calls) |
| On A, step down to B, 200 tokens out | $0.0023 | $0.00303 | after 1 call |

Rule of thumb: with these prices a step-down pays within a call or two, while a step-up never pays back in money. The no-switch rule (more than 3x the cost of staying) therefore stops only engine-driven step-ups on a warm cache.

**Prefer switching when the cache is cold** (`decide()`, rule `cold-cache-switch`; policy `prefer_switch_when_cold`). When `isCacheWarm()` is false because of an idle gap longer than the lifetime, a compaction or a move to a backup route, and at the start of a sub-task, the engine is followed at confidence 0.60 instead of 0.70, and a step-down needs no clean turns. Test: `tests/policy.test.ts`, "cold cache is preferred for switching".

**Estimates against reported usage.** Each usage record carries `estimate_check` (estimated input-side cost against the provider-reported one). `scripts/build-results.ts` tabulates this per configuration in RESULTS.md. The drift explanation is written there after the runs.

## What each switch loses
These are logged in `switch_loses` on each switched decision:
- the warm prompt cache;
- the old model's thinking blocks, which Pi drops after a switch;
- provider-specific tool-call and reasoning formatting, plus thought signatures (Google, NVIDIA and OpenRouter serialise these differently);
- for a sub-task, the parent's history.

**Switching into Gemini needs a format fix.** Gemini 3 rejects a request (HTTP 400, "missing a thought_signature") when an earlier model step's first function call has no thought signature. After a B to A step-up those calls came from Nemotron, and Pi drops foreign signatures. This killed a real Best run on copier (11 December). `src/gemini-compat.ts` adds Google's documented dummy value `skip_thought_signature_validator` (Gemini API docs, "Thought signatures") to those calls only, in `before_provider_request`, and logs `gemini-skip-signature`. The value is constant, so the cached prefix stays stable. Tested offline: `GEMINI_A=1 tests/integration/run.sh` gets a 400 from the mock without the fix and succeeds with it.

Changing effort does not change the prompt prefix, so we expect it to keep the cache. This is not yet verified, and the logs will check it (`cache_read` on the first call after an effort change).

## Compaction
Pi's compaction rewrites the history into a summary, so the cached prefix no longer matches. On `session_compact` the router marks the cache cold. The next call is then a cheap moment, priced as cold. The code is `pi.on("session_compact")` in `extension/index.ts`, which calls `Router.onCompaction()`, which sets `compactedSinceLastCall`. `isCacheWarm()` then returns false. The compaction request itself (a `direct` request) goes to the route of the last call, whose cache it can reuse. Pi's own context management is left alone.

## Does a model change take effect at the next LLM call?
**Yes, it is tested offline.** `tests/integration/run.sh` runs real Pi 1.8.0 with this plugin against a local mock OpenAI-compatible server that logs the model named in each request. In the recorded run:
1. Calls 1 and 2 ran `false` (a failed command each).
2. The router decided a `step-up` before call 3.
3. The mock server received `model-a` on call 3, the very next request.

The same test shows that `COPPERLINE_AUTOSELECT=1` hands a session started on a physical model over to the router before the first request, which is how Harbor runs Best. Because routing goes through `route()`, every request is routed by construction. `pi.setModel()` is used only by `/route off` and `/route on`.

## Allowed models
`isAllowedModel()` (`src/policy.ts`) is checked in `route()` before every request. A model that is not one of the policy's routes, or a paid route while paid routes are off, raises an error and is never called.

## Routes, provider errors and keys (`src/keys.ts`, `Router.pickRoute()`)
- Each tier lists routes in order. A has one route, Google. B has three: NVIDIA (free), then OpenRouter `:free`, then OpenRouter paid (only while `allow_paid_routes` is true).
- Every route has its own key pool. Keys come only from environment variables, and records name a key by slot, such as `nvidia#2`.
- **Per-minute 429 (`src/rate-limit.ts`):** Gemini words a per-minute limit as "quota exceeded… billing", which Pi treats as final; this killed the real A run on copier. The plugin wraps `fetch`: Google's `quotaId` `…PerMinute…` means wait, `…PerDay…` does not (per-day errors also carry a short `retryDelay`, so the delay cannot decide). It waits `retryDelay` + 1 s and resends the same request to the same model and key, at most 3 waits of 90 s (`errors.rate_limit_wait`), in A, B and Best alike, logged as `http-429-wait`.
- **Bare 429 (1.6.0):** NVIDIA answers its short-window limit with only `{"status":429,"title":"Too Many Requests"}`, with no delay and no quota id. Calls succeed again seconds later, but cooling down for 5/15/45 s let Pi's retries run out, and two B runs on hermes-webui ended with reward 0. Such a 429 (unless it says per-day) is now waited out on the same request, model and key: 20, 40, 60, 90, then 120 s (`bare_429_wait_seconds`).
- **Per-day 429 in Best:** Google's per-day error is final for Pi, so before this fix the hermes Best run ended on A's daily limit even though B was free (12 December). Now the route cools for an hour, and the wrapper hands Pi a plain, retryable rate-limit error instead. Pi retries, and the router sends the retry to B (`error-keys-exhausted`). Until A recovers, no rule may pick a tier whose routes are all cooling, unless a floor requires it. Pinned runs and `/route off` pass Google's error through unchanged, so they stop.
- **Other 429s:** cool the key (Retry-After, 5/15/45 s; an hour for per-day), then next key, next route, other tier, unless a floor or a pin forbids it. Gemini quota is per project, so extra keys help only from other projects.
- **503:** after 2 in a row, use the next key.
- **413:** move to the other tier.
- A move to a backup route counts the cache as cold.
- Pi's cache-warming requests are stopped, because they would spend free quota.

## Cost reporting and replay
- Actual spend is $0 on free routes. Paid-route calls record `actual_cost_usd`.
- Reference cost is the reported tokens × the `policy.yaml` prices, split into uncached input, cached input and output.
- The receipt's "pinned to A" figure is an estimate. **Drift found:** on copier, version 1 said about $0.028 against $0.046 for the real A run (39% low). It assumed a perfect cache on A (cached input is a tenth of the price) and reused the routed run's output counts (Gemini bills thinking as output). `estimatePinnedToA()` now uses A's measured cache share and A/B output ratio from the trace, and shows perfect-cache and no-cache bounds. A pinned run can still take a different number of calls; RESULTS.md compares per task.
- `scripts/replay.ts` re-applies a changed policy to recorded decisions.
