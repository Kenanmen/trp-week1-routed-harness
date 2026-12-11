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
| Sub-task | When the agent calls the `subtask` tool | Only a written spec: goal, known facts, files, done-when (≤ 4,000 tokens). This is the one place the plugin assembles context | A fresh child Pi process with a cold cache, which is a cheap moment to choose a model. The child routes per call as well |

## Stability and effort
- **Hold:** after a switch, softer reasons to switch again wait for 3 calls (`hold`). Trouble signals, floors, errors and context fit are not held back.
- **Strong-call budget:** at most 40 calls on A per task (`strong-call-budget`).
- **Effort:** effort is set on every call, separately from the model. Effort is high while a trouble signal lasts and medium once it clears. Each decision record notes `effort_changed`.

## Switch-cost model (`src/cost.ts`)
The cache counts as warm only if all four hold: the last call was on the same model, the gap is shorter than the cache lifetime (300 s, an assumption checked against logs), no compaction has happened since, and the last prompt size is known.
- stay = cached tokens × cached price + uncached tokens × input price + expected output × output price
- switch = whole prefix × the new model's cache-write price + expected output × output price
- break-even calls = (switch − stay) ÷ (steady cost per call on the old model − steady cost per call on the new one)

Prefix size is the last reported prompt + output, plus about 4 characters per token for the messages that came after it. Every decision logs `stayUsd`, `switchUsd` and `breakEvenCalls`. Every usage record logs the reported cached and uncached tokens and compares them with the estimate (`estimate_check`).

**Worked example** (60K-token prefix, warm, 1K tokens out):
- Staying on B costs $0.00076. Switching to A costs $0.0205, about 27 times more, and never pays back on cost. Step-ups therefore happen only on trouble signals or floors.
- Staying on A costs $0.0043. Switching down to B costs $0.0032, which is cheaper even on the first call, so a step-down is limited only by the clean-turn and confidence rules.

## What each switch loses
These are logged in `switch_loses` on each switched decision:
- the warm prompt cache;
- the old model's thinking blocks, which Pi drops after a switch;
- provider-specific tool-call and reasoning formatting, plus thought signatures (Google, NVIDIA and OpenRouter serialise these differently);
- for a sub-task, the parent's history.

Changing effort does not change the prompt prefix, so we expect it to keep the cache. This is not yet verified, and the logs will check it (`cache_read` on the first call after an effort change).

## Compaction
Pi's compaction rewrites the history into a summary, so the cached prefix no longer matches. On `session_compact` the router marks the cache cold. The next call is then a cheap moment, priced as cold. The compaction request itself (a `direct` request) goes to the model whose cache is warm. Pi's own context management is left alone.

## Does a model change take effect at the next LLM call?
**Yes, it is tested offline.** `tests/integration/run.sh` runs real Pi 1.8.0 with this plugin against a local mock OpenAI-compatible server that logs the model named in each request. In the recorded run:
1. Calls 1 and 2 ran `false` (a failed command each).
2. The router decided a `step-up` before call 3.
3. The mock server received `model-a` on call 3, the very next request.

The same test shows that `COPPERLINE_AUTOSELECT=1` hands a session started on a physical model over to the router before the first request, which is how Harbor runs Best. Because routing goes through `route()`, every request is routed by construction. `pi.setModel()` is used only by `/route off` and `/route on`.

## Routes, provider errors and keys (`src/keys.ts`, `Router.pickRoute`)
- Each tier lists routes in order. A has one route, Google. B has three: NVIDIA (free), then OpenRouter `:free`, then OpenRouter paid (only while `allow_paid_routes` is true).
- Every route has its own key pool. A 429 on OpenRouter's free listing therefore does not block its paid listing.
- Keys come only from environment variables (`.env` is git-ignored). Records name a key by its slot, such as `nvidia#2`, never by value.
- **429:** the key cools down (Retry-After, or 5/15/45 s), and the next key of the route is used. Then the next route. If the tier has no route left, the work moves to the other tier, unless a floor forbids it.
- **503:** after 2 in a row on one key, the next key is used.
- **413:** the work moves to the other tier.
- A move to a backup route keeps the model but counts the cache as cold (`routeChangedSinceLastCall`), and the record says so.
- Pi's own cache-warming requests are stopped, because they would spend free-tier quota.
- Google counts free-tier quota per project and OpenRouter counts it per account, so extra keys add quota only when they come from different projects or accounts.

## Cost reporting
- Actual spend is $0 on free routes. A call on the paid OpenRouter route records its cost in `actual_cost_usd`, and the receipt sums it.
- Reference cost is the provider-reported tokens × the published paid prices in `policy.yaml`, split into uncached input, cached input and output.
- The receipt's "pinned to A" figure is an estimate: the same tokens at A's prices, assuming A's cache had covered each previous prompt.

## Replay
`scripts/replay.ts <policy.yaml> traces/*.jsonl` re-applies a changed policy to the recorded engine inputs and outputs, and lists every decision that would change.
