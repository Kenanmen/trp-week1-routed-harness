# Known gaps

Every gap we know of, as of the commit that changes this file. We remove a line only when the repository shows that it is fixed.

## Evidence not yet gathered
- **No live runs yet.** As of 11 December 2026, everything is tested offline only: 34 unit tests, plus real Pi 1.8.0 against a local mock provider (`tests/integration/run.sh`). RESULTS.md, FAILURES.md, CLAIMS.md results and MEMO.md are filled only from the held-out runs.
- **Prices are unverified.** The A and B prices in `policy/policy.yaml` come from Pi 1.8.0's model catalog. For B, a second lookup gave lower prices ($0.02 in, $0.10 out, against $0.05 and $0.16). Both versions pass the 3x rule. Until the pages are checked, every reference cost carries this uncertainty.
- **Cache lifetime is assumed.** It is set to 300 s for both models. Neither provider publishes an implicit-cache lifetime, and the drift section in RESULTS.md is where this gets checked.
- **Effort and the cache are unverified.** We assume that changing effort keeps the cache, but have not verified it. NVIDIA's API ignores effort for Nemotron 3.5 Lightning (Pi catalog: `supportsReasoningEffort: false`), so effort changes only matter on A.
- **Key rotation is untested on real providers.** The header swap (`before_provider_headers`) and the env-var key were tested with a mock provider only.
- **Harbor path is untested here.** The adapter imports and the run script builds the right commands (dry run with a stub), but `harbor run -t swe-rebench/<id>` through `harbor_adapter.copperline_pi:CopperlinePi` has not yet run end to end.

## Design limits
- **The logistic engine is not fitted.** Its weights are hand-set (v0). They have not been fitted to any run.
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
