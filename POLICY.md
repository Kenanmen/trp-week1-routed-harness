# Copperline routing policy, version 1.0.0

The rules live in one file, [`policy/policy.yaml`](policy/policy.yaml). This page explains each one in plain words. The name in brackets is what appears as `rule` in every decision record in `traces/`, so you can find each rule in action.

**How a decision is made.** Before every call to a model, a decision engine looks at the session and *suggests* a model. The engine's answer is only advice. The rules below then decide. Floors are checked last, so no engine answer and no sentence in the task can push work below a floor.

## 1. Allowed models
Only these two models are ever called. Prices are the published paid prices, checked on 10 December 2026. On free tiers we pay $0, so these prices are used only to report what the same work would have cost.

| Tier | Model | Provider | Input | Cached input | Output (per 1M tokens) |
|---|---|---|---|---|---|
| A (strong) | Gemini 4 Hydrogen | Google AI Studio | $1.50 | $0.075 | $7.50 |
| B (cheap) | Nemotron 3 Ultra (`:free`) | OpenRouter | $0.25 | $0.10 | $2.00 |

A costs 6 times B on input and 3.75 times on output. The Nemotron price is OpenRouter's headline listing (provider KT). Other providers list it at up to $0.75 in and $3.30 out.

## 2. Where work starts [`start`, `subtask-start`]
Every task, and every sub-task, starts on **B** at medium effort.

## 3. Floors [`floor:floor-sensitive-paths`]
If the agent reads, edits or runs a command on anything under `payments/` or `auth/`, or the task names such a path, the work runs on **A**, whatever else is true. The task text can raise a floor but can never lower one.

## 4. Cost ceiling per task [`cost-ceiling`]
Once a task has used **$1.00** at reference prices, the router stops moving up to A. A floor still wins.

## 5. Latency target [`latency-target`]
If the last 3 calls on A averaged more than **60 seconds**, and nothing forces A, the router moves down to B.

## 6. When to step up to A [`step-up`, `step-up-hold`, `engine-step-up`]
Any **one** of these moves the work to A at high effort:
- 2 failed commands among the last 5 tool results;
- 2 failing test runs in a row;
- the same file edited 3 times;
- 4 turns without progress, where progress means a successful edit or a passing test run. Before the first edit, reading around is normal, so this only starts counting after 10 turns.

The engine can also ask for A by itself, at confidence 0.70 or more. The router follows it only at a cheap moment (see rule 8).

## 7. When to step back down to B [`step-down`]
**All** of these must hold: 3 clean turns on A (no failed command and no failing test), the engine is at least 0.70 confident that B will do, and the switch is affordable (see rule 8).

## 8. When not to switch [`no-switch-cost`, `stay`]
A switch throws away the warm cache, so the first call on the new model pays full price for the whole conversation. The router does not switch when the switch would make the next call **more than 3 times** dearer than staying, unless a floor or a step-up signal forces it. A "cheap moment" is always affordable: the cache has gone cold, Pi has just compacted the conversation, or a new message or sub-task starts.

## 8b. Context fit [`context-fit`]
If the conversation grows past 90% of B's 262K-token window, the work moves to A, which has a 1M-token window.

## 9. Provider errors [`error-413`, `error-keys-exhausted`]
- **429 (rate limit):** wait (Retry-After, or 5, 15 then 45 seconds) and use the next key of the same provider. If every key is cooling down, use the other provider, unless a floor forbids it.
- **503 (overloaded):** retry on the same key. After 2 in a row, use the next key.
- **413 (request too large):** switch provider, because retrying will not help.

## 10. The off switch [`off-switch`]
Typing `/route off` (or setting `COPPERLINE_ROUTING=off`) pins every call to **A**, the model Copperline runs today. `/route on` turns routing back on.

## 10b. Pinned measurement runs [`pinned`]
For the baseline measurements, configurations A and B pin every call to one model (`COPPERLINE_PIN=A` or `COPPERLINE_PIN=B`). The plugin still records usage, but it never switches.

## 11. Sub-tasks
A sub-task gets a written spec (its goal, what is already known, the files, and when it is done), up to 4,000 tokens. It does not get the full history. The floor check reads the spec, so a sub-task on `payments/` code still runs on A.

## Changing this policy
Edit `policy/policy.yaml`, raise `version`, and replay the change against past traces before using it.
