# Design

Pi 1.8.0 (`@earendil-works/pi-coding-agent`), Harbor 0.28.0, and Harbor's Pi adapter extended by `harbor_adapter/copperline_pi.py`. A is Gemini 3.5 Flash-Lite (Google). B is Nemotron 3.5 Lightning (NVIDIA first, then OpenRouter). Provider errors, keys, cost reporting and logs are covered in [ARCHITECTURE.md](ARCHITECTURE.md).

## How a call is routed
The plugin registers a virtual model, `copperline/auto`. Pi calls its `route()` before **every** LLM request, and the router returns a physical model and a thinking level. No Pi code is patched.

```
Pi request ─► features (signals.ts) ─► engine.suggest() ─► policy.decide() ─► model + effort + key
                                         (advice only)       (floors last)        │
     trace: decision record (inputs, advice, rule, stay/switch estimate) ◄────────┘
     message_end ─► usage record (reported cached/uncached tokens, latency, cost) ─► receipt
```

## Engines and their shared interface
`DecisionEngine.suggest(features) → {tier, effort, confidence, why}` (`src/types.ts`). There are two engines, chosen with `COPPERLINE_ENGINE`. Neither uses an LLM, and we do not use Jev.
- **rules** (`src/engines/rules.ts`) counts trouble signals: failed commands, failing test runs, repeated edits to one file, and turns without progress. Two or more signals give A at 0.85 confidence. One signal gives A at 0.60. Otherwise it suggests B.
- **logistic** (`src/engines/logistic.ts`) is a sigmoid over 7 scaled session features. Its weights (v0) are hand-set and have not been fitted.

The policy (`src/policy.ts`) takes the advice without knowing which engine gave it. Floors are applied in `finish()`, after every other rule, so no engine answer and no task text can go below a floor (`tests/policy.test.ts`).

## Levels of routing and the context each one receives
| Level | When it decides | Context the model receives | What it costs |
|---|---|---|---|
| Per call | Before every LLM request | Pi's own context, unchanged: system prompt, tools, history or Pi's compaction summary | A switch loses the warm cache (below) |
| Sub-task | When the agent calls the `subtask` tool (`src/subtask.ts`) | Only a written spec from `buildSpec()`, at most 4,000 tokens. This is the one place the plugin assembles context | A fresh child Pi process with a cold cache, which is a cheap moment to choose a model. The child routes per call, and its cost counts against the parent's ceiling |

**The spec** has four parts:
- **Goal.**
- **What the parent already found**, so the child does not rediscover it.
- **Files involved**, which the floor check also reads.
- **Done when.**

It is logged as a `subtask-spec` event. A sub-task stops at 80 calls, 900 s, 25 turns without progress, or 8 unchanged turns after tests pass. The parent then gets the child's last message and the stop reason. These limits were added after a real sub-task looped for 843 calls (FAILURES.md, bug 3).

**Where the plugin touches the outgoing request.**
- `before_provider_headers` sets the chosen API key.
- `before_provider_request` makes one change, only on Gemini-format payloads: Google's skip value goes in the empty thought-signature field of earlier tool calls that another model made. That is the format fix under "What each switch loses", and without it a switch into Gemini fails.
- Message text, the system prompt and the tool list are never changed. There is no `context` handler.

## Stability and effort
- **Hold.** After a switch, softer reasons to switch again wait 3 calls. Trouble signals, floors, errors and context fit are not held.
- **Budget.** At most 40 calls on A per task, and $1 per task including sub-tasks.
- **Effort.** In Best, effort is set on every call, separately from the model: high while a trouble signal lasts, medium otherwise. Decision records mark `effort_changed`. The pinned baselines (A and B) keep Pi's own default effort. That change came after the counted runs, which applied the effort rule in A and B too (KNOWN_GAPS.md).

## Switch-cost model (`src/cost.ts`)
`estimateStayVsSwitch()` runs inside `decide()`, before `route()` returns, so every estimate exists before the switch it prices.

The cache is warm only if all of these hold:
- the last call was on the same model and route;
- the gap is shorter than the cache lifetime (300 s, an assumption);
- no compaction has happened since;
- the last prompt size is known.

The estimates:
- **stay** = cached tokens × cached price + uncached × input price + expected output × output price
- **switch** = whole prefix × the new model's cache-write price + expected output × output price
- **break-even calls** = (switch − stay) ÷ (steady cost per call on the old model − on the new one)

Prefix size is the last reported prompt plus output, plus about 4 characters per token for newer messages. Every decision logs `stayUsd`, `switchUsd` and `breakEvenCalls`. Every usage record logs the reported cached and uncached tokens against the estimate (`estimate_check`), and RESULTS.md tabulates the drift.

**When a switch pays** (60K-token warm prefix, policy prices):

| Situation | Stay | Switch | Break-even |
|---|---|---|---|
| On B, step up to A, 1K tokens out | $0.00076 | $0.0205 (27x) | never on cost; a step-up is bought for quality |
| On B, cache cold after an idle gap | $0.00316 | $0.0205 (6.5x) | never on cost, but the cache is already lost, so this is the cheapest time to step up |
| On A, step down to B, 1K tokens out | $0.0043 | $0.00316 | immediately |
| On A, step down to B, 200 tokens out | $0.0023 | $0.00303 | after 1 call |

With these prices a step-down pays within a call or two, and a step-up never pays back in money. The no-switch rule (no switch that costs more than 3 times staying) therefore stops only engine-driven step-ups on a warm cache. When the cache is cold (idle gap, compaction, backup route or sub-task start), the engine is followed at 0.60 instead of 0.70 (`cold-cache-switch`).

## What each switch loses
These are logged in `switch_loses` on each switched decision:
- the warm prompt cache;
- the old model's thinking blocks, which Pi drops after a switch;
- provider-specific tool-call and reasoning formats;
- for a sub-task, the parent's history.

**Switching into Gemini also needs a format fix.**
- **The failure.** Gemini 3 rejects a request (HTTP 400, "missing a thought_signature") when the first function call of an earlier step has no signature. After a B to A step-up, those calls came from Nemotron, and Pi drops foreign signatures. This killed a real Best run (FAILURES.md, bug 1).
- **The fix.** `src/gemini-compat.ts` adds Google's documented dummy value `skip_thought_signature_validator` to those calls only. The value is constant, so the cached prefix stays stable.
- **The test.** `GEMINI_A=1 tests/integration/run.sh` gets a 400 from the mock without the fix and succeeds with it.

Changing effort does not change the prompt prefix, so we expect it to keep the cache. This is not verified (KNOWN_GAPS.md).

## Compaction
Pi's compaction rewrites the history into a summary, so the cached prefix no longer matches. On `session_compact`, `Router.onCompaction()` sets `compactedSinceLastCall`, `isCacheWarm()` returns false, and the next call is priced as cold, which makes it a cheap moment to switch. The compaction request itself (`direct`) goes to the last call's route, whose cache it can reuse. Pi's context management is otherwise left alone.

## Does a model change take effect at the next LLM call?
**Yes, tested offline.** `tests/integration/run.sh` runs real Pi 1.8.0 with the plugin against a local mock server that logs the model named in each request:
1. Calls 1 and 2 ran a failing command.
2. The router decided `step-up` before call 3.
3. The mock received `model-a` on call 3.

`COPPERLINE_AUTOSELECT=1` hands a session started on a physical model to the router before its first request, which is how Harbor runs all three configurations. In Harbor runs, each trace opens with a `start` event that names the policy, engine and keys, and an `autoselect` event that shows the plugin was loaded.
