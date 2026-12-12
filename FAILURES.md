# Failures

12 December 2026, ~11:30 UTC. Written from the traces and verifier output reported by the Mac run thread, plus the fixes on `main`. All counted runs are finished; the Best runs that count were made on plugin `c340ddd` (copier on `ca64397`), policy 1.6.0. Lines marked _to confirm_ need a look at the trace or verifier output on Kenan's Mac, under `runs/`.

## 1. Plugin bugs the live runs found (all fixed, then rerun)

The first real runs failed on the plugin, not on the tasks. Each bug was fixed offline, with tests and no quota, and pushed to `main`. The full log is in `overnight-fixes.md` (project files).

| # | What failed | Run where it was seen | Matches prediction | Mechanism | Fix (commit, policy) |
|---|---|---|---|---|---|
| 1 | Gemini rejected the step-up call: HTTP 400 "Function call is missing a thought_signature" | Best / copier-org__copier-2646, call 15 | none | The earlier tool calls came from Nemotron. Pi drops foreign signatures, and Gemini 3 requires one on the first function call of each earlier step. Pi retried 4 times and the run ended | Add Google's documented `skip_thought_signature_validator` to earlier unsigned calls (`2260906`, 1.4.0) |
| 2 | A per-minute 429 ended the task | A / copier-org__copier-2646 | Sessions stall on rate-limit errors at the afternoon peak (at night here) | Gemini words a per-minute limit as "You exceeded your current quota … billing". Pi's retry check treats "quota exceeded" and "billing" as final | Read Google's `quotaId`, wait `retryDelay` + 1 s, and resend to the same model (`2260906`, 1.4.0) |
| 3 | A sub-task never returned: 843 calls in 50 minutes, ending in Harbor's 3,000 s `AgentTimeoutError`, and no receipt was written. Reference cost $1.2333, about 5.6 times A's $0.2188 on the same task | Best / olofk__fusesoc-776_interface | none | Nothing capped a sub-task. Tests were already passing, and the child had gone 744 turns without progress. The verifier still passed (reward 1) because the change on disk was correct | Sub-task caps: 80 calls, 900 s, 25 turns without progress, 8 unchanged turns after tests pass. Cost counts against the parent. Receipt written after every call (`fdf2b6e`, 1.5.0). Note: in this run `strong-call-budget` (665 times) and then `cost-ceiling` (118 times) held the router on B, as designed, but neither rule ends a run |
| 4 | NVIDIA's bare 429 (`{"status":429,"title":"Too Many Requests"}`, no Retry-After) ended B early, twice | B / nesquena__hermes-webui-330_interface, two attempts, reward 0 | Sessions stall on rate-limit errors at the afternoon peak (at night here) | With no delay given, the plugin passed the 429 straight to Pi. Pi's quick retries ran out, although calls succeed again a few seconds later | Treat a bare 429 as a short-window limit: wait 20, 40, 60, 90, then 120 s, same model (`ca64397`, 1.6.0) |
| 5 | Gemini's per-day limit ended Best although B was free | Best / nesquena__hermes-webui-330_interface, call 17 | Sessions stall on rate-limit errors at the afternoon peak (at night here) | Google's per-day error (`GenerateRequestsPerDayPerProjectPerModel-FreeTier`, limit 500) is final for Pi, so no retry ever reached the router. Separately, the same 429 set a 15 s cooldown that overwrote the 1 h one | In Best only: rest the route for an hour, hand Pi a retryable error, and route the retry to B. A later 429 never shortens a cooldown (`c340ddd`, 1.6.0 unchanged) |

| 6 | The receipt leaves out tokens reported on calls that then failed | Best / sigma67__ytmusicapi-909_interface (1.4.0): receipt $0.2637, usage records $0.3535 | none | `buildReceipt()` skips usage records with an error, but the provider had already reported (and would bill) those tokens. All other receipts match their traces | **A reporting bug, not a routing one.** `scripts/build-results.ts` now counts those tokens, so RESULTS.md is right. The receipt itself is fixed after the Best reruns, so the plugin does not change mid-run (_not yet fixed_) |
| 7 | The main agent looped until Harbor's 3,000 s timeout, and Best failed a task A had solved | Best / pyinfra-dev__pyinfra-1679_interface, policy 1.6.0 (`c340ddd`), final run: reward 0, 11 of 13 tests passed (`test_load_ssh_config_proxyjump` and `test_proxyjump_propagates_connecttimeout` failed) | Best fails a held-out task that A passes | The last edit came at tool call 53 of 168. After that the agent ran about 96 repeated bash echoes of "FIX COMPLETE". `turnsWithoutProgress` reached 110 with `lastTestRunPassed` true, but no rule ends the main session: the 1.5.0 stop rule covers sub-tasks only. `strong-call-budget` fired 117 times, holding the looping session on B. About 32 minutes went to rate-limit waits (NVIDIA 67, Gemini 6). Reference cost $0.3653 by usage records ($0.2968 on the receipt, bug 6), against $0.1451 for A, which solved it | **Not fixed.** A main-session loop guard is listed in KNOWN_GAPS.md. No plugin change was made while the remaining Best runs were in progress |
| 8 | Repeated Gemini 503s ended Best sessions although B was available | Best / sigma67__ytmusicapi-909_interface try 2 (call 49, no edits) and Best / olofk__fusesoc-776_interface (after the fix was already correct; kept, reward 1), both on `c340ddd` | Sessions stall on rate-limit errors at the afternoon peak (a provider error, not a rate limit) | Gemini answered 503 "high demand". The rule `step-up-hold` kept Pi's retries on A (calls 46 to 49 on ytmusicapi), and Pi's retries ran out. `c340ddd` moves to B only on a per-day 429, not on repeated 503s | **Not fixed.** Listed in KNOWN_GAPS.md. No plugin change was made while the final Best runs were in progress |

Also found by the live runs: the receipt's pinned-to-A estimate was low. It gave $0.028 against $0.046 measured on copier, because it assumed a perfect cache. The fix is in `2260906`, and the drift is described in DESIGN.md.

## 2. Broken attempts kept as evidence

These runs ended because of a plugin bug or of Harbor's setup, not because the model failed the task. They are kept in `runs/broken/<config>/` and are not counted in RESULTS.md. Two counted runs, A/copier and Best/copier, were each solved on their third attempt.

| # | Config / task | Policy | How it ended | Cause |
|---|---|---|---|---|
| 1 | Best / copier-org__copier-2646 (attempt 1) | 1.3.0 | HTTP 400 at the B to A switch, missing thought_signature | Bug 1 |
| 2 | Best / copier-org__copier-2646 (attempt 2) | 1.4.0 | Harbor's 360 s setup timeout. It was running in parallel with B, and made no model calls | Harbor setup, not the plugin |
| 3 | A / copier-org__copier-2646 (attempt 1) | 1.3.0 | Gemini per-minute token limit. Pi gave up before the 47 s delay | Bug 2 |
| 4 | A / copier-org__copier-2646 (attempt 2) | 1.5.0 | Harbor setup timeout during the Node install. No model calls | Harbor setup, not the plugin |
| 5 | B / nesquena__hermes-webui-330_interface (attempt 1) | 1.5.0 | NVIDIA bare 429 after 6 calls ($0.0031) | Bug 4 |
| 6 | B / nesquena__hermes-webui-330_interface (attempt 2) | 1.5.0 | NVIDIA bare 429 after 17 calls ($0.0112) | Bug 4 |
| 7 | Best / nesquena__hermes-webui-330_interface | 1.6.0 (`ca64397`) | Gemini daily limit (500 requests) at call 17 | Bug 5 |
| 8 | Best / sigma67__ytmusicapi-909_interface (try 1) | 1.6.0 (`c340ddd`) | Harbor setup timeout. No model calls | Harbor setup, not the plugin |
| 9 | Best / sigma67__ytmusicapi-909_interface (try 2) | 1.6.0 (`c340ddd`) | Gemini 503 "high demand" at call 49, after 0 edits | Bug 8 |

Last night's policy 1.4.0 Best runs are not broken, but they were replaced by the reruns on the fixed plugin. They are kept in `runs/superseded/Best/`, and section 3 quotes them for reference.

Also: the first test Harbor run, against the mock, timed out while pulling the image. Best/fusesoc on 1.4.0 counts as solved (reward 1), but it ended in Harbor's `AgentTimeoutError` (bug 3).

## 3. Tasks not solved

From the verifier output. Rows marked "Best (final)" are the counted runs on policy 1.6.0. Rows marked "Best (1.4.0)" are the superseded runs in `runs/superseded/Best/`, kept for reference.

| Task | Config | Cost | Tests failed | Why |
|---|---|---|---|---|
| copier-org__copier-2646 | B | $0.05 | 1 of 7: `test_cleanup_on_interrupt_during_git_clone` | B put its cleanup under `except Exception`, which does not catch `KeyboardInterrupt`, so a temp clone was left behind |
| nesquena__hermes-webui-330_interface | A | $0.58 | 4 of 8: the three `skip_env` 1/true/yes tests and `test_api_key_set_in_os_environ_after_apply` | Neither model handled the required `HERMES_WEBUI_SKIP_ONBOARDING` variable. **The task is underspecified:** the tests need that variable, but the instruction never names it, because its Interface section is empty |
| nesquena__hermes-webui-330_interface | B | $0.0334 (attempt 3, 46 calls, 1.6.0) | The same 4 of 8 | Same as A |
| nesquena__hermes-webui-330_interface | Best (1.4.0) | $0.38 | 3 of 8: `test_skip_env_unset_leaves_default_false`, `test_api_key_set_in_os_environ_after_apply`, `test_no_key_provided_does_not_set_environ` | It marked onboarding complete whenever chat was ready. The other two failed with `FileNotFoundError` for `settings.json`, likely from a new early return. The same underspecification applies |
| pyinfra-dev__pyinfra-1679_interface | B | $0.03 | 2 of 13: `test_connecttimeout_sets_timeout_kwarg`, `test_proxyjump_propagates_connecttimeout` | `ConnectTimeout` was not passed through, so the timeout stayed `None` |
| nesquena__hermes-webui-330_interface | Best (final) | $0.2496 | 5 of 8: the three `skip_env` 1/true/yes tests, `test_api_key_set_in_os_environ_after_apply`, and `test_no_key_provided_does_not_set_environ` (a test that passed before the change) | Same underspecification. It also broke one test that passed before, so it did worse than A and B (4 of 8 failed) |
| pyinfra-dev__pyinfra-1679_interface | Best (final) | $0.3653 | 2 of 13: `test_load_ssh_config_proxyjump`, `test_proxyjump_propagates_connecttimeout` | The main agent looped after its last edit until Harbor's timeout (bug 7) |
| sigma67__ytmusicapi-909_interface | Best (final) | $0.363 counting failed calls, $0.217 on the receipts | All, same `ImportError` | It edited `continuations.py` and `mixins/playlists.py` but never added `PlaylistSortOrder`, like A and B |
| pyinfra-dev__pyinfra-1679_interface | Best (1.4.0) | $0.17 | 1 of 13: `test_load_ssh_config_proxyjump` | "expected call not found": a mocked call got different arguments |
| sigma67__ytmusicapi-909_interface | A | $0.23 | All: `ImportError` on `PlaylistSortOrder`, so no tests ran | The instruction specifies this class, and all three configurations skipped it |
| sigma67__ytmusicapi-909_interface | B | $0.03 | All, same `ImportError` | Same |
| sigma67__ytmusicapi-909_interface | Best (1.4.0) | $0.26 by receipt, $0.35 counting failed calls (bug 6) | All, same `ImportError` | Same |

## 4. Prediction outcomes

One row per prediction in PREDICTIONS.md: the 3 interim rows and the 7 rows of the 2026-12-11 addendum. The name is used exactly as written there. Outcome is 1 if it happened in the held-out runs and 0 if not. `scripts/brier.ts` reads this table. Only the Best reruns on the fixed plugin (`c340ddd`) count for the Best rows, as Kenan decided on 12 December. The 1.4.0 Best runs stay in this file as evidence. Every row is now 0 or 1.

| Prediction | Outcome (1/0) | Evidence | Why it did or did not happen |
|---|---|---|---|
| Routing was off, but the cheap model still ran | 0 | `scripts/run-harbor.sh` never sets `COPPERLINE_ROUTING=off`, and no run used `/route off` | The off switch was never engaged |
| Cache hit rate fell to zero overnight | 0 | Cache hit rate per run: B 91.6% to 96.2%, A pooled 87.4%. Only single early calls read 0 | Both providers report cached tokens, and Pi maps them correctly |
| Sessions stall on rate-limit errors at the afternoon peak | 0 | Section 2: rows 3, 5, 6 and 7 | Scored strictly. Runs did stall on rate limits (Gemini per-minute and per-day, NVIDIA short-window), but at night, not at an afternoon peak. The mechanism the prediction named, a shared quota hit by parallel runs, did not occur, because runs went one at a time |
| NVIDIA's free route rate-limits B and the router falls back to OpenRouter in at least one held-out run | 0 | NVIDIA did rate-limit B (bug 4), but no usage record uses an OpenRouter route | No OpenRouter key was set, so there was no route to fall back to |
| At least one call goes to the paid OpenRouter listing (actual spend > $0) | 0 | `actual_cost_usd` is 0 in all 1,087 usage records of the counted runs (and in the broken and superseded runs too), and in every receipt | Same reason |
| B's reported cache hit rate is 0 across a whole run | 0 | B by run: 95.9%, 96.2%, 94.2%, 91.6%, 92.5% | NVIDIA reports cached tokens for Nemotron |
| Best fails a held-out task that A passes | 1 | pyinfra: A passed ($0.1451). The counted Best run on `c340ddd` failed 2 of 13 tests after an agent loop and a timeout (bug 7) | Best started on B and stayed there: the strong-call budget held it on B while the session looped, as the prediction's reason expected (Best starts weak and steps up only on trouble) |
| The subtask tool is never called in any Best run | 0 | Counted run Best/ytmusicapi on `c340ddd` called `subtask` ($0.023 by its receipt). Best/fusesoc on 1.4.0 also called it | The agent did use the tool when a task had a separable part |
| The strong-call budget (40) or the $1 cost ceiling stops a step-up in at least one Best run | 1 | Counted run Best/pyinfra on `c340ddd`: `strong-call-budget` fired 117 times while the session looped (bug 7). The 1.4.0 runs, which do not count, also show it (hermes 7 times, fusesoc 665) | The budget was used up early in a long session, and every later step-up was refused, as designed. Here that kept a looping session on B |
| The switch estimates miss the reported input cost by more than 50% on average in Best | 1 | `scripts/build-results.ts` over the counted Best runs: on the 27 calls that switched model, the estimate missed reported input cost by 108% on average. **Over all 406 Best calls it missed by 48%**, which would score 0. Kenan scored it on the switch calls, because the prediction names switch estimates (12 December) | The miss was an overestimate: the router priced the whole prefix as uncached on a switch ($0.162 estimated, $0.078 reported), but 16 of the 27 switch calls still read cache from an earlier visit to that model (RESULTS.md, drift explanation) |


Brier score, from `node --experimental-strip-types scripts/brier.ts`: **0.3005 over 10 predictions** (0.25 = always answering 0.5). If the switch-estimate prediction were scored on all 406 calls instead (outcome 0), it would be 0.2905.

So the predictions were worse calibrated than answering 0.5 every time. The biggest misses were confident calls in the wrong direction: the strong-call budget stopping a step-up (said 0.15, happened), the subtask tool never being called (said 0.7, it was called), and the OpenRouter fallback (said 0.6, impossible without an OpenRouter key).

## 5. Failures nobody predicted

- **Provider wording decides whether Pi retries.** In bugs 2 and 5, Google answers both per-minute and per-day limits with "quota exceeded … billing", and Pi 1.8.0 treats that wording as final. The plugin's routing logic never ran, because Pi never asked it again.
- **Switching models mid-task breaks Gemini's tool-call format** (bug 1). The cost model priced the switch, but did not know the switch was impossible without a format fix.
- **A sub-task can outlive the whole task's time budget** (bug 3). The budget and ceiling rules kept it on the cheap model, but nothing ended it.
- **The plugin's own key cooldowns overwrote each other** (bug 5). One 429 was counted twice, and the shorter cooldown won.
- **The receipt undercounted failed calls** (bug 6).
- **A provider overload (503) can end a session that could have moved to B** (bug 8).
- **The main agent can loop with no rule to end it** (bug 7). Its own trouble signal, 110 turns without progress, was seen and logged, but the policy only acts on that signal to choose a model, and the strong-call budget had already ruled out A.
- **Harbor's setup timeouts when runs overlap** (section 2, rows 2 and 4). These are not plugin failures, but they cost two attempts.
- **Some held-out tasks fail for every configuration for reasons routing cannot touch.** hermes is underspecified, and on ytmusicapi all three configurations skipped a class the instruction names.
