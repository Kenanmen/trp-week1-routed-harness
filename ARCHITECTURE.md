# Architecture (one page)

Copperline is a Pi 1.8.0 extension. Pi calls the router before every LLM request. The router picks a model and a key, and writes one line about it. DESIGN.md has the reasoning, and POLICY.md has the rules.

```
Pi agent loop
  │  before every request: route(messages, reason)          extension/index.ts → src/router.ts
  ▼
features (src/signals.ts) → engine advice (src/engines) → policy decides (src/policy.ts, floors last)
  │                                                          cost of stay vs switch (src/cost.ts)
  ▼
route + key for the chosen tier (src/keys.ts)  ── decision record ──► traces/<session>.jsonl
  │
  ▼
outgoing request:  key header (before_provider_headers)
                   Gemini skip thought-signature on foreign tool calls (before_provider_request)
                   fetch wrapper: rate-limit waits (src/rate-limit.ts)
  │
  ▼
provider (Google AI Studio for A, NVIDIA for B, OpenRouter as B's backup) ── usage record ──► traces
                                                                          receipt after every call
```

**Allowed models.** `isAllowedModel()` is checked before every request. A model outside the policy's routes, or a paid route while paid routes are off, raises an error and is never called. Pi's cache-warming requests are stopped, because they would spend free quota. A move to a backup route counts the cache as cold.

**Models and routes.**
- **A** is Gemini 3.5 Flash-Lite (Google).
- **B** is Nemotron 3.5 Lightning. Its routes are NVIDIA's free API, then OpenRouter's free listing, then OpenRouter's paid listing, which is used only while `allow_paid_routes` is true.
- Each route has its own key pool.

## Provider errors

| Error | What the plugin does | Where |
|---|---|---|
| **429 per minute** (Google: `quotaId …PerMinute…` with `retryDelay`) | Waits `retryDelay` + 1 s and resends the same request to the same model and key. At most 3 waits of 90 s. This happens before Pi sees the error, because Pi would stop on Google's "quota exceeded" wording | `src/rate-limit.ts` |
| **429 with no delay** (NVIDIA: `{"status":429,"title":"Too Many Requests"}`) | Treated as a short-window limit. Waits 20, 40, 60, 90, then 120 s, resending the same request each time | `src/rate-limit.ts` |
| **429 per day** (`…PerDay…`) | Not waited on. The route rests for an hour. In Best, Pi gets a retryable error and the router sends the retry to the other tier (`error-keys-exhausted`). Pinned A and B runs stop | `src/rate-limit.ts`, `Router.onDailyLimit()` |
| **Other 429** | The key cools for 5, 15, then 45 s (never shortening a longer cooldown). Then the router tries the next key, the next route, and finally the other tier, unless a floor or a pin forbids it | `src/keys.ts`, `Router.pickRoute()` |
| **503** | Retry on the same key. After 2 in a row, use the next key | `src/keys.ts` |
| **413** (request too large) | Switch to the other tier, because a retry will not help | `src/policy.ts`, rule `error-413` |
| **400 thought_signature** (switching into Gemini) | Prevented: earlier tool calls from another model get Google's documented skip value | `src/gemini-compat.ts` |

## $0 actually paid against reference cost
- **Actual spend.** Every usage record carries `actual_cost_usd`. It is $0 on free routes, and only OpenRouter's paid listing is charged. On these runs no OpenRouter key was set, so the paid route could not be used.
- **Reference cost.** This is the provider-reported tokens times the published paid prices in `policy/policy.yaml`, split into uncached input, cached input and output. RESULTS.md and the receipt report both figures side by side.
- **Pinned-to-A estimate.** The receipt's "pinned to A" figure is labelled an estimate, with perfect-cache and no-cache bounds. **Drift found:** on copier, the first version estimated $0.028 against $0.046 for the real A run, 39% low. It assumed a perfect cache on A and reused the routed run's output counts, although Gemini bills its thinking as output. `estimatePinnedToA()` now uses A's measured cache share and the A/B output ratio from the trace.
- **Failed calls.** The receipt leaves out tokens reported on calls that then failed (FAILURES.md, bug 6). RESULTS.md counts them.

## Logs you can replay
- `traces/<session>.jsonl` is append-only JSON lines:
  - a `decision` record before each call: the engine's inputs and advice, the policy rule and its text, the cost estimate, the chosen route, and what a switch loses;
  - a `usage` record after each call: tokens, latency, reference and actual cost;
  - an `event` record for each wait, key cooldown, compaction, sub-task and stop;
  - a `subtask_usage` record for each sub-task.
- `<session>.receipt.txt` and `.json` are rewritten after every call and on SIGTERM.
- `scripts/replay.ts` re-applies a changed policy to the recorded decisions. `scripts/build-results.ts` rebuilds RESULTS.md from `runs/`.

## Keys stay out of the repository
- Keys come only from environment variables, such as `GEMINI_API_KEYS`, `NVIDIA_API_KEYS` and `OPENROUTER_API_KEYS`, read from a local `.env` that is git-ignored.
- Records name a key by its slot, such as `nvidia#2`, never by its value. A test checks that no key reaches a trace (`tests/router.test.ts`).
- The Harbor adapter passes keys into the container as environment variables only.
- Google counts quota per project, so extra Gemini keys help only if they come from different projects.
