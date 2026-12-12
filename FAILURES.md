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


Brier score, from `node --experimental-strip-types scripts/brier.ts`: **0.3005 over 10 predictions**. No probability or outcome was changed after the runs. The probabilities are as committed in PREDICTIONS.md (interim rows on 9 December, addendum on 11 December before any outcome was known).

### 4a. Against the 0.5 baseline

Answering 0.5 to every question scores 0.25. **Our 0.3005 is worse than that baseline**, so as a set these predictions carried no useful information. Two things are hidden inside the average:

| Group | Predictions | Brier | Against 0.25 |
|---|---|---|---|
| Interim rows (9 December) | 3 | 0.1425 | Better |
| Addendum rows (11 December) | 7 | 0.3682 | Worse |
| All | 10 | 0.3005 | Worse |

- **Too high on average.** The mean probability was 0.40, but 3 of the 10 events happened (0.30).
- **The ranking was poor.** The three events that happened got 0.40, 0.15 and 0.45 (mean 0.33). The seven that did not got a mean of 0.43. A useful forecaster puts more probability on what happens than on what does not; we did the reverse.
- **The scoring choice does not change the verdict.** Kenan scored the switch-estimate row on the 27 switch calls (outcome 1), as its wording names switch estimates. Scored over all 406 calls (outcome 0) the total would be 0.2905, still worse than 0.25.

### 4b. Each prediction, worst first

"Overconfident" means too much probability on something that did not happen; "underconfident" means too little on something that did.

| Prediction | Said | Happened | Error² | Direction | Why the forecast missed |
|---|---|---|---|---|---|
| Strong-call budget or $1 ceiling stops a step-up | 0.15 | 1 | 0.7225 | Underconfident | We reasoned from the $1 ceiling, which was indeed never reached in a counted run. We treated 40 strong calls as needing a rare, long, struggling task. Long tasks were not rare: Best/pyinfra made 186 calls and A/hermes 70. Once a session passes 40 strong calls, every later step-up is refused, so one long Best run was enough (`strong-call-budget` fired 117 times on pyinfra). |
| Subtask tool never called in any Best run | 0.70 | 0 | 0.4900 | Overconfident | We judged whether tasks *need* delegation, not whether the model would *use* a tool it is offered. The tool is offered in every Best session, and the model called it in 2 of the 5 counted runs (pyinfra, ytmusicapi). "Never, across 5 sessions" is a strong claim: even a 25% chance per session gives only 0.24 for "never". |
| NVIDIA rate-limits B and the router falls back to OpenRouter | 0.60 | 0 | 0.3600 | Overconfident | The first half happened often (229 bare-429 waits in B and Best). The second half could not happen: no OpenRouter key was set for the runs, so there was no route to fall back to. We priced the likely cause and not the whole chain, and we did not fold a setup fact into the number. |
| Best fails a held-out task that A passes | 0.40 | 1 | 0.3600 | Underconfident | The reason was right (Best starts on the weaker model), but the number was too low. Best starts on a model that later solved 1 task in 5 against A's 3, so losing at least one of A's 3 was more likely than not. The actual loss (pyinfra) came from an agent loop, a mechanism we had not considered. |
| Sessions stall on rate-limit errors at the afternoon peak | 0.55 | 0 | 0.3025 | Overconfident | The prediction itself said it drops to about 0.2 if Harbor runs tasks one at a time. They did run one at a time, but the number was committed before that was confirmed and never lowered. Stalls on rate limits did happen, at night and for other reasons (bugs 2, 4 and 5), and are scored strictly as 0. |
| B's reported cache hit rate is 0 for a whole run | 0.55 | 0 | 0.3025 | Overconfident | This was a coin flip on a fact we did not know: whether NVIDIA reports cached tokens. It does (B pooled 94.7%). The first B run's log could have settled it at no quota cost, before committing a number. |
| Switch estimates miss by more than 50% on average | 0.45 | 1 | 0.3025 | Slightly underconfident | Near 0.5, so little was lost. The miss went the other way from what we feared: switches were **over**estimated (the router priced the whole prefix as cold, but 16 of 27 switch calls still read cache from an earlier visit to that model). |
| Cache hit rate fell to zero overnight | 0.35 | 0 | 0.1225 | Mildly overconfident | Both providers report cached tokens and Pi maps them correctly. The risk was real at the interim, when nothing had been checked. |
| At least one paid OpenRouter call | 0.20 | 0 | 0.0400 | About right | Needed NVIDIA and the OpenRouter free listing to run out together. With no OpenRouter key, it could not happen at all. |
| Routing was off, but the cheap model still ran | 0.05 | 0 | 0.0025 | Well calibrated | The off switch was never engaged in a Harbor run, as the reason said. |

The interim rows did better than the addendum rows because they were low-probability statements about rare failures. The addendum rows were mostly close to 0.5 on facts we could have checked, or confident on claims of the form "never" or "at least once" across many sessions, where small per-session rates add up.

### 4c. What we would predict differently next time

1. **Fold known setup facts into the number before committing.** Which keys exist and whether runs are parallel were known, or knowable, when the addendum was written. With no OpenRouter key, the fallback and paid-call rows should have been near 0.02. With runs one at a time, the afternoon-stall row should have been the 0.2 its own reason gave.
2. **Settle checkable facts from logs, not by guessing near 0.5.** NVIDIA's cache reporting was visible in the first B run's usage records at no quota cost. A 0.55 on a fact one log line can settle is a guess, not a forecast.
3. **Convert per-session rates into "never" and "at least once" claims.** For an event across 5 sessions, estimate the per-session chance q first, then use 1 − (1 − q)^5 for "at least once" and (1 − q)^5 for "never". With q = 0.25 for a sub-task call, "never" is 0.24, not 0.70. With q = 0.3 for a 40-strong-call session, "at least once" is 0.83, not 0.15.
4. **Anchor on the baselines' gap.** Once A and B results exist, "Best fails where A passes" should start from how many of A's passes B also gets. Here B shared 1 of A's 3.
5. **Hindsight numbers, for illustration only (not scored):** budget stops a step-up 0.6; sub-task never called 0.25; OpenRouter fallback 0.02; paid call 0.02; B zero cache 0.1; Best fails where A passes 0.6. These are written after seeing the results and are not part of the score.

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
