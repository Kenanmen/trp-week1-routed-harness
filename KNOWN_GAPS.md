# Known gaps

Every gap we know of, as of the commit that changes this file. We remove a line only when the repository shows that it is fixed.

## Evidence not yet gathered
- **Live runs started on 11 December 2026 and the first ones failed on plugin bugs.** On copier-org__copier-2646, the Best run died on a Gemini thought-signature error after a B to A switch, and the A run died on per-minute 429s. Both are fixed in policy 1.4.0 (see below), tested offline only: 52 unit tests, plus real Pi 1.8.0 against a local mock provider (`tests/integration/run.sh`). RESULTS.md, FAILURES.md, CLAIMS.md results and MEMO.md are filled only from the held-out runs.
- **Prices are unverified.** The A and B prices in `policy/policy.yaml` come from Pi 1.8.0's model catalog. For B, a second lookup gave lower prices ($0.02 in, $0.10 out, against $0.05 and $0.16). Both versions pass the 3x rule. Until the pages are checked, every reference cost carries this uncertainty.
- **Cache lifetime is assumed.** It is set to 300 s for both models. Neither provider publishes an implicit-cache lifetime, and the drift section in RESULTS.md is where this gets checked.
- **Effort and the cache are unverified.** We assume that changing effort keeps the cache, but have not verified it. NVIDIA's API ignores effort for Nemotron 3.5 Lightning (Pi catalog: `supportsReasoningEffort: false`), so effort changes only matter on A.
- **Key rotation is untested on real providers.** The header swap (`before_provider_headers`) and the env-var key were tested with a mock provider only.
- **The Gemini thought-signature fix is tested offline only.** A real Best run failed on 11 December when stepping up from Nemotron to Gemini (HTTP 400, missing thought_signature). The fix adds Google's documented skip value. It passes a unit test and a mock that rejects unsigned calls the way Gemini does, but no real Gemini call has used it yet.
- **The per-minute 429 wait is tested offline only.** It was tested against a mock that returns Google-shaped 429 bodies. Without the wait, Pi stops after one per-minute 429. With it, the same request is resent to the same model and succeeds. Two things are not yet confirmed on real Gemini: the exact quotaId text for the input-tokens-per-minute limit (we match any `PerMinute`), and whether a Pi request timeout could cut a wait of up to 91 s short.
- **The per-day move to B is tested offline only.** Before this fix, a per-day 429 on A ended the hermes-webui-330 Best run (12 December, plugin ca64397). To keep going on B, the plugin replaces Google's final-sounding error with a retryable one, and it does this only in Best. The tests cover this with a mock and with Pi's own retry check, but no real per-day limit has hit it yet. This fix leaves policy.yaml unchanged at 1.6.0. Only runs that hit A's daily limit behave differently.
- **NVIDIA's limit window is inferred, not documented.** The bare-429 waits (20 to 120 s, at most about 5.5 minutes per request) come from run timings, where calls succeeded a few seconds after a 429. B runs on hermes-webui-330 ended twice on these 429s before 1.6.0.
- **Extra Gemini keys may not help.** Google counts quota per project, and the plugin cannot tell which project a key belongs to. After a per-day limit, or once the waits are used up, it still moves to the next key.
- **The pinned-to-A estimate cannot see a different path.** Since 1.4.0 it uses the measured cache share and output length. But a pinned A run may take more or fewer calls than the routed run the estimate is computed from.
- **Harbor path is untested here.** The adapter imports and the run script builds the right commands (dry run with a stub), but `harbor run -t swe-rebench/<id>` through `harbor_adapter.copperline_pi:CopperlinePi` has not yet run end to end.

## Design limits
- **The logistic engine is not fitted.** Its weights are hand-set (v0). They have not been fitted to any run.
- **Sub-task limits are new and tested offline only.** They were added after a real fusesoc Best run whose sub-task looped for 843 calls until Harbor's 3,000 s limit. They pass unit tests and a real-Pi mock run in which a looping sub-task is stopped after 25 turns without progress. The thresholds (80 calls, 900 s, 25 turns, 8 turns after passing tests) are judgement calls and have not been tuned on real tasks. The fusesoc Best result (reward 1) came from policy 1.4.0, before these limits.
- **The sub-task level depends on the model.** It is exercised only if the model chooses to call the `subtask` tool. If no held-out run calls it, the second routing level is unproven on real tasks, and FAILURES.md and CLAIMS.md must say so.
- **Floors match on substrings.** `auth/` also matches `oauth/`, and the whole task text is searched. This over-triggers, which is the safe direction, but it can send work to A that does not need it.
- **Prefix size is partly estimated.** New messages since the last call are counted at about 4 characters per token. The reported prompt size replaces the estimate after every call.
- **Key pools are per process.** Two Harbor tasks running in parallel would share one provider quota without knowing it. The run script uses `-n 1` to avoid this.
- **No turn cap.** This is by decision. A task can use many calls, which spends daily free quota. The $1 cost ceiling and the 40-call strong budget still apply.
- **The paid fallback can spend money.** If both free routes for B are rate-limited, OpenRouter's paid listing is used and recorded in `actual_cost_usd`. Setting `allow_paid_routes: false` stops this.
- **Pi version.** Pi is pinned to 1.8.0. Version 1.9.0 (9 December) was not tested.
- **`/route` is not exercised end to end.** The interactive command (`/route`, `/route off`, `/route on`) has unit-level coverage of its parts (`explainLatest()`, the `off-switch` rule), but no automated test drives it inside a live session.

## Process
- **PREDICTIONS.md was committed at the interim with a "DRAFT" line, and is read as committed.** It names the earlier model pool (Hydrogen, Flash-Lite, Nemotron on NIM). The three incidents it predicts still apply to the current design.
