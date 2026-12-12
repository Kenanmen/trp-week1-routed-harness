# Claims

Each claim has a confidence and the file behind it. The claims about results are filled only from the held-out runs in RESULTS.md. With 5 held-out tasks, one task is 20 points of pass rate, so no claim about quality reaches beyond "no difference large enough to see on 5 tasks".

## About the plugin (evidence: code and offline tests)

| Claim | Confidence | Evidence |
|---|---|---|
| No engine answer and no task text can push work below a floor | High | `src/policy.ts` `decide()` → `finish()` applies floors last; `tests/policy.test.ts` "floor holds", "task text can raise a floor but never lower it", "floors also hold for every engine we ship" |
| Two engines share one interface and swap without a policy change | High | `src/types.ts` `DecisionEngine`; `src/engines/index.ts` `makeEngine()`; `tests/integration/run.sh` with `ENGINE=logistic` |
| A model change made by the router takes effect at the very next LLM call | High | In all 34 switches of the counted Best runs, the usage record of that same call names the newly chosen model (`runs/Best/*/*/*/agent/copperline/*.jsonl`, `decision_id` join). Also `tests/integration/run.sh` (the mock server log shows `model-a` on the call after the `step-up` decision); DESIGN.md "Does a model change take effect" |
| Every switch is priced before it happens, from prefix size, cache state and prices | High | `src/cost.ts` `estimateStayVsSwitch()` called in `decide()` before `route()` returns; `estimate` in every decision record |
| Compaction is treated as a cache reset | High | `extension/index.ts` `session_compact` → `Router.onCompaction()`; `src/cost.ts` `isCacheWarm()`; `tests/cost.test.ts` |
| The plugin changes no message text, system prompt or tool list outside sub-tasks | High | `extension/index.ts`: `before_provider_headers` sets the API key header; `before_provider_request` only adds Gemini's documented skip thought-signature value to earlier unsigned tool calls (`src/gemini-compat.ts`) |
| A sub-task cannot run unbounded: it stops at 80 calls, 900 s, 25 turns without progress, or 8 unchanged turns after tests pass, and its cost counts against the parent's ceiling and budget | Medium (the limits were not reached in the counted runs) | The two sub-tasks in the counted Best runs ended on their own (18 and 26 calls) and their cost was added to the parent (`subtask-end` events in `traces/Best/`). `tests/subtask.test.ts`; `MOCK_SUBTASK=1 tests/integration/run.sh`, where a looping sub-task is stopped after 35 calls and the parent finishes. Real failure it fixes: fusesoc Best, 843 sub-task calls (policy 1.4.0) |
| In Best, A's per-day limit no longer ends the task: it carries on on B; pinned A still stops | Medium (offline only: no counted run hit a per-day limit) | `tests/ratelimit.test.ts` (uses Pi's own `isRetryableAssistantError`); `GEMINI_A=1 MOCK_429=day tests/integration/run.sh` (Best moves to B) and with `COPPERLINE_PIN=A` (stops). Real failure it fixes: hermes-webui-330 Best, 12 December |
| A bare NVIDIA 429 (no delay given) no longer ends a B run: the plugin waits 20 to 120 s and resends to the same model | High | 229 bare-429 waits in the counted B and Best runs (`http-429-wait` events in `traces/B/` and `traces/Best/`), and every B run finished. `tests/ratelimit.test.ts`; `MOCK_429=bare COPPERLINE_PIN=B AUTOSELECT=1 tests/integration/run.sh`. Real failure it fixes: B on hermes-webui-330, twice (policy 1.5.0) |
| A per-minute 429 (Gemini's "quota exceeded" wording) no longer ends the task: the plugin waits the provider's retryDelay and resends to the same model, in A, B and Best | High | 98 per-minute waits in the counted A and Best runs (`http-429-wait` events), and no counted run ended on a per-minute 429. `tests/ratelimit.test.ts`; `GEMINI_A=1 MOCK_429=minute tests/integration/run.sh` (also with `COPPERLINE_PIN=A`). Without the wait, Pi stops after one 429 |
| The receipt's pinned-to-A estimate no longer assumes a perfect cache | High (code) / unmeasured (accuracy) | `estimatePinnedToA()` in `src/receipt.ts`, tests in `tests/ratelimit.test.ts`. Version 1 was $0.028 against $0.046 measured on copier; the new accuracy is checked in RESULTS.md |
| A B to A switch into Gemini no longer fails with "missing a thought_signature" | High for these runs | 23 switches into Gemini in the counted Best runs, none with a 400 (`traces/Best/`). Unit test in `tests/router.test.ts`; `GEMINI_A=1 tests/integration/run.sh` fails without the fix and passes with it |
| No API key is written to traces | High | `tests/router.test.ts` "no keys leak" |

## About the results (evidence: RESULTS.md)

12 December, ~11:30 UTC. All rows use the counted runs. Best ran on policy 1.6.0 (`c340ddd`; copier on `ca64397`).

| Claim | Confidence | Evidence |
|---|---|---|
| B (Nemotron) is much cheaper per task than A (Gemini Flash-Lite): $0.031 against $0.268 on average, about 9 times less, and cheaper on every task (3 to 19 times) | High for these 5 tasks | RESULTS.md, Summary (reference costs: B $0.155 total, A $1.340 total) |
| B solves fewer tasks than A: 1 of 5 against 3 of 5 | Low. That is 2 tasks out of 5, close to run-to-run noise, with one run each | RESULTS.md, Per task |
| Some tasks need only the cheap model: fusesoc passed on B for $0.015, against $0.22 on A | Medium (one task, one run each) | RESULTS.md, Per task |
| Routing did not save money on these 5 tasks: Best cost $1.349 in total against A's $1.340, and $0.674 per passed task against A's $0.447 | Medium. The totals are measured, but one run per task, and Best's total includes $0.37 of tokens on calls that failed | RESULTS.md, Summary and Best against A |
| Best passed 2 of 5 against A's 3 of 5 | Low. One task, within run-to-run noise. The task Best lost (pyinfra) was lost to an agent loop, not to the cheap model's code | RESULTS.md, Where Best did worse than A; FAILURES.md bug 7 |
| The switch estimates are rough: on the 27 calls that switched model they missed reported input cost by 108% on average, and over all 406 Best calls by 48% | Medium (measured, one run per task) | RESULTS.md, Switch estimates; FAILURES.md section 4 |
| Each of the 6 runs broken on the first night was broken by the plugin (rate-limit handling, a Gemini format rule, or a sub-task with no stop rule), not by the model | High | FAILURES.md, sections 1 and 2 |

## Weakest claim
"B solves fewer tasks than A." It rests on 5 tasks with one run each, and a two-task gap is within what reruns could change. The cost claim is much stronger: B was cheaper on every task, by 3 to 19 times.
