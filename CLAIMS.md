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
| The plugin changes no messages, system prompt or tool list outside sub-tasks | High | `extension/index.ts`: only `before_provider_headers` (API key header) touches the request |
| No API key is written to traces | High | `tests/router.test.ts` "no keys leak" |

## About the results (evidence: RESULTS.md, filled after the held-out runs)

| Claim | Confidence | Evidence |
|---|---|---|
| _Best's cost per passed task compared with A's_ | _set from the runs_ | _RESULTS.md, Summary by configuration_ |
| _Pass rate of Best compared with A, with the noise caveat_ | _set from the runs_ | _RESULTS.md, Where Best did worse than A_ |
| _How well the switch estimates matched reported usage_ | _set from the runs_ | _RESULTS.md, Switch estimates against reported usage_ |

## Weakest claim
_To be written after the runs: which claim above has the thinnest evidence, and why._
