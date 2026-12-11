# Claims

Each claim has a confidence and the file behind it. The claims about results are filled only from the held-out runs in RESULTS.md. With 5 held-out tasks, one task is 20 points of pass rate, so no claim about quality reaches beyond "no difference large enough to see on 5 tasks".

## About the plugin (evidence: code and offline tests)

| Claim | Confidence | Evidence |
|---|---|---|
| No engine answer and no task text can push work below a floor | High | `src/policy.ts` `decide()` → `finish()` applies floors last; `tests/policy.test.ts` "floor holds", "task text can raise a floor but never lower it", "floors also hold for every engine we ship" |
| Two engines share one interface and swap without a policy change | High | `src/types.ts` `DecisionEngine`; `src/engines/index.ts` `makeEngine()`; `tests/integration/run.sh` with `ENGINE=logistic` |
| A model change made by the router takes effect at the very next LLM call | High in Pi 1.8.0 with a mock provider; not yet observed on real providers | `tests/integration/run.sh` (the mock server log shows `model-a` on the call after the `step-up` decision); DESIGN.md "Does a model change take effect" |
| Every switch is priced before it happens, from prefix size, cache state and prices | High | `src/cost.ts` `estimateStayVsSwitch()` called in `decide()` before `route()` returns; `estimate` in every decision record |
| Compaction is treated as a cache reset | High | `extension/index.ts` `session_compact` → `Router.onCompaction()`; `src/cost.ts` `isCacheWarm()`; `tests/cost.test.ts` |
| The plugin changes no message text, system prompt or tool list outside sub-tasks | High | `extension/index.ts`: `before_provider_headers` sets the API key header; `before_provider_request` only adds Gemini's documented skip thought-signature value to earlier unsigned tool calls (`src/gemini-compat.ts`) |
| A per-minute 429 (Gemini's "quota exceeded" wording) no longer ends the task: the plugin waits the provider's retryDelay and resends to the same model, in A, B and Best | Medium (offline only) | `tests/ratelimit.test.ts`; `GEMINI_A=1 MOCK_429=minute tests/integration/run.sh` (also with `COPPERLINE_PIN=A`). Without the wait, Pi stops after one 429 |
| The receipt's pinned-to-A estimate no longer assumes a perfect cache | High (code) / unmeasured (accuracy) | `estimatePinnedToA()` in `src/receipt.ts`, tests in `tests/ratelimit.test.ts`. Version 1 was $0.028 against $0.046 measured on copier; the new accuracy is checked in RESULTS.md |
| A B to A switch into Gemini no longer fails with "missing a thought_signature" | Medium (offline only) | Unit test in `tests/router.test.ts`; `GEMINI_A=1 tests/integration/run.sh` fails without the fix and passes with it. Not yet seen on a real Gemini call |
| No API key is written to traces | High | `tests/router.test.ts` "no keys leak" |

## About the results (evidence: RESULTS.md, filled after the held-out runs)

| Claim | Confidence | Evidence |
|---|---|---|
| _Best's cost per passed task compared with A's_ | _set from the runs_ | _RESULTS.md, Summary by configuration_ |
| _Pass rate of Best compared with A, with the noise caveat_ | _set from the runs_ | _RESULTS.md, Where Best did worse than A_ |
| _How well the switch estimates matched reported usage_ | _set from the runs_ | _RESULTS.md, Switch estimates against reported usage_ |

## Weakest claim
_To be written after the runs: which claim above has the thinnest evidence, and why._
