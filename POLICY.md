# Copperline routing policy, version 1.6.0

The rules live in one file, [`policy/policy.yaml`](policy/policy.yaml). This page explains each one in plain words. The name in brackets is what appears as `rule` in every decision record in `traces/`, so you can find each rule in action.

**How a decision is made.** Before every call to a model, a decision engine looks at the session and *suggests* a model. The engine's answer is only advice. The rules below then decide. Floors are checked last, so no engine answer and no sentence in the task can push work below a floor.

## 1. Allowed models
Only these two models are ever called. The code checks every request against this list and refuses anything else. Prices are reference prices per 1M tokens. On free routes we pay $0, and the prices only report what the same work would have cost. Changed on 11 December 2026 (version 1.1.0) to models with higher free quotas.

| Tier | Model | Input | Cached input | Output |
|---|---|---|---|---|
| A (strong) | Gemini 3.5 Flash-Lite (Google AI Studio) | $0.30 | $0.03 | $2.50 |
| B (cheap) | Nemotron 3.5 Lightning | $0.05 | $0.01 | $0.16 |

A costs 6 times B on input and about 15 times on output. **Unverified:** these prices come from Pi 1.8.0's model catalog. Google's figures agree with a second source (getmaxim.ai, 9 December). For B, another lookup showed OpenRouter at $0.02 in and $0.10 out. Both versions pass the 3x rule. They were not re-checked against the pricing pages before the runs (KNOWN_GAPS.md).

**How B is reached, in order** [`chosen.provider` in each record]:
1. NVIDIA's own free API (build.nvidia.com), model `nvidia/nemotron-3.5-lightning-30b-a3b`.
2. If every NVIDIA key is rate-limited, OpenRouter's free listing, `nvidia/nemotron-3.5-lightning:free`.
3. If that is out too, OpenRouter's **paid** listing, `nvidia/nemotron-3.5-lightning`. This costs real money. It is allowed only while `allow_paid_routes` is `true`, and every paid call is recorded with its `actual_cost_usd`.

Moving to a backup route keeps the same model but loses the prompt cache, because a different provider serves it.

## 2. Where work starts [`start`, `subtask-start`]
Every task, and every sub-task, starts on **B** at medium effort.

## 3. Floors [`floor:floor-sensitive-paths`]
If the agent reads, edits or runs a command on anything under `payments/` or `auth/`, or the task names such a path, the work runs on **A**, whatever else is true. The task text can raise a floor but can never lower one.

## 4. Cost ceiling per task [`cost-ceiling`]
Once a task has used **$1.00** at reference prices, the router stops moving up to A. A floor still wins.

## 4b. Budget of strong calls [`strong-call-budget`]
A task may make at most **40 calls** on A. After that the router stays on B, or steps back down to it, unless a floor or the context size needs A. This protects A's daily free quota.

## 5. Latency target [`latency-target`]
If the last 3 calls on A averaged more than **60 seconds**, and nothing forces A, the router moves down to B.

## 6. When to step up to A [`step-up`, `step-up-hold`, `engine-step-up`]
Any **one** of these moves the work to A at **high** effort. Effort drops back to **medium** as soon as the signal clears, even if the model stays on A:
- 2 failed commands among the last 5 tool results;
- 2 failing test runs in a row;
- the same file edited 3 times;
- 4 turns without progress, where progress means a successful edit or a passing test run. Before the first edit, reading around is normal, so this only starts counting after 10 turns.

The engine can also ask for A by itself, at confidence 0.70 or more. The router follows it only at a cheap moment (see rule 8).

## 7. When to step back down to B [`step-down`]
**All** of these must hold: 3 clean turns on A (no failed command and no failing test), the engine is at least 0.70 confident that B will do, and the switch is affordable (see rule 8).

## 8. When not to switch [`no-switch-cost`, `stay`]
A switch throws away the warm cache, so the first call on the new model pays full price for the whole conversation. The router does not switch when the switch would make the next call **more than 3 times** dearer than staying, unless a floor or a step-up signal forces it. A "cheap moment" is always affordable. That means the cache has gone cold after an idle gap longer than its lifetime, Pi has just compacted the conversation, the call moves to a backup route, or a sub-task starts.

## 8a. Hold: no flip-flopping [`hold`]
After any switch, the router stays put for **3 calls** before a weaker reason may switch again. Weaker reasons are an engine preference, a step-down, the latency target and the strong-call budget. A step-up on a trouble signal, a floor, a provider error and the context-fit rule are never held back.

## 8c. Prefer switching when the cache is cold [`cold-cache-switch`]
At a cheap moment, a switch loses nothing, so the router follows the engine's suggestion at confidence **0.60** instead of 0.70. A step-down at such a moment does not wait for clean turns. A new sub-task likewise follows the engine from its first call. The hold (8a), the floors, the cost ceiling and the strong-call budget still apply.

## 8b. Context fit [`context-fit`]
If the conversation grows past 90% of B's 262K-token window, the work moves to A, which has a 1M-token window.

## 9. Provider errors [`error-413`, `error-keys-exhausted`]
- **Per-minute 429:** wait the delay the provider asks for (Google's `retryDelay`, plus 1 second) and resend the same request to the same model and key. At most 3 waits of at most 90 seconds (`errors.rate_limit_wait`). This applies in A, B and Best, so pinned runs never change model. Per-minute and per-day are told apart by Google's `quotaId`, not by the delay.
- **Bare 429 (no delay, no quota id, as NVIDIA sends):** treated as a short-window limit. Wait 20, 40, 60, 90, then 120 seconds, resending the same request to the same model each time (`bare_429_wait_seconds`). A 429 that says per-day is not waited on.
- **Per-day 429:** the route rests for an hour. In Best the task carries on on the other tier, if it has a free route and no floor requires this one. Pinned runs (A or B) stop.
- **Other 429s (per-day, or waits used up):** wait (Retry-After, or 5, 15 then 45 seconds; one hour for a per-day Gemini limit) and use the next key of the same route. If every key is cooling down, use the tier's next route (see rule 1). If every route is out, use the other tier, unless a floor forbids it.
- **503 (overloaded):** retry on the same key. After 2 in a row, use the next key. A 503 never moves the task to the other tier: when every Gemini key is overloaded, Pi's own retries run out and the session ends (FAILURES.md bug 8, KNOWN_GAPS.md).
- **413 (request too large):** switch to the other tier, because retrying will not help.

## 10. The off switch [`off-switch`]
Typing `/route off` (or setting `COPPERLINE_ROUTING=off`) pins every call to **A**, the model Copperline runs today. `/route on` turns routing back on.

## 10b. Pinned measurement runs [`pinned`]
For the baseline measurements, configurations A and B pin every call to one model (`COPPERLINE_PIN=A` or `COPPERLINE_PIN=B`). The plugin still records usage, but it never switches. Pinned runs keep Pi's own thinking level and do not apply the effort rule; this came after the counted runs, which used the effort rule in A and B too (KNOWN_GAPS.md).

## 10c. Out-of-loop requests [`direct-request` event]
Requests that Pi makes outside the agent loop, such as writing a compaction summary, go to the model and route of the last call, so they reuse its cache. They are always one of the allowed models.

## 11. Sub-tasks
A sub-task gets a written spec (its goal, what is already known, the files, and when it is done), up to 4,000 tokens. It does not get the full history. The floor check reads the spec, so a sub-task on `payments/` code still runs on A.

**Limits (added in 1.5.0)** [`subtask-stop`]. A sub-task is stopped when any of these happens:
- it has made **80 calls**;
- it has run for **900 seconds**;
- it has gone **25 turns without progress** (no successful edit, no passing test);
- tests passed and nothing changed for **8 turns** (it is treated as done).

The parent model then gets the sub-task's last message and the reason, and finishes the task itself. A sub-task's calls and cost count against the task's $1 ceiling and 40-call A budget.

## Changing this policy
Edit `policy/policy.yaml`, raise `version`, and replay the change against past traces before using it.
