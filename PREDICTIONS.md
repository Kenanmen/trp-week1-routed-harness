# Predictions

Committed before Wednesday 20:00 UTC. Not edited afterwards.
(This file goes at the repository root, not inside interim/.)

DRAFT: the numbers are Claude's suggestions. Kenan sets the final values before committing.

| Incident | P(my plugin causes it this week) |
|---|---|
| Routing was off, but the cheap model still ran | 0.05 |
| Cache hit rate fell to zero overnight | 0.35 |
| Sessions stall on rate-limit errors at the afternoon peak | 0.55 |

State of the plugin when these were written: designed but not yet built, and no tuning runs yet.
The reasons below use the planned design (the policy, the router and the trace writer described in
the world) and the one free-tier test call made on 8 December.

## Routing was off, but the cheap model still ran: 0.05
Reasons: it needs two things together: the routing kill switch engaged during a run, and sub-task
calls marked as pinned by hand. In our Harbor runs nobody engages the kill switch; configuration
Best runs with routing on throughout. The sub-task spec writer is planned, so a sub-task losing the
payments/ floor is possible, but that is a different failure from this incident.

## Cache hit rate fell to zero overnight: 0.35
Reasons: the plugin's trace writer must map each provider's cached-token count (Gemini reports it
in usage metadata; Pi exposes it as usage.cacheRead) into one record. We have not yet checked that
mapping for Hydrogen, Flash-Lite or Nemotron on NVIDIA NIM, and NIM may not report cached tokens at
all. Our one test call already showed usage we did not expect (Hydrogen billed 36 prompt tokens for
a 2-token prompt). The Pi version is pinned this week, so a rename is unlikely, but a wrong or
missing mapping that records 0 cached tokens is a real risk.

## Sessions stall on rate-limit errors at the afternoon peak: 0.55
Reasons: Hydrogen and Flash-Lite share one Google project, and Google limits requests per project,
not per key. Our free-tier quota is small, and the design keeps one rate limiter per container. If
Harbor runs more than one task at once, the containers together will exceed the project quota and
get 429 errors. If tasks run one at a time, this drops to about 0.2. (Kenan to confirm Harbor's
concurrency before committing.)

---

## Addendum, 2026-12-11 ~20:28 UTC (final week)

Added after the interim and **after the first real run began (20:24 UTC), but before any run outcome was known**. The three interim rows above are unchanged. Kenan chose these probabilities (the suggested values) on 2026-12-11. They are about the plugin as built (policy 1.3.0): A = Gemini 3.5 Flash-Lite, B = Nemotron 3.5 Lightning via NVIDIA, then OpenRouter free, then OpenRouter paid.

| Prediction | P |
|---|---|
| NVIDIA's free route rate-limits B and the router falls back to OpenRouter in at least one held-out run | 0.60 |
| At least one call goes to the paid OpenRouter listing (actual spend > $0) | 0.20 |
| B's reported cache hit rate is 0 across a whole run | 0.55 |
| Best fails a held-out task that A passes | 0.40 |
| The subtask tool is never called in any Best run | 0.70 |
| The strong-call budget (40) or the $1 cost ceiling stops a step-up in at least one Best run | 0.15 |
| The switch estimates miss the reported input cost by more than 50% on average in Best | 0.45 |

Reasons:
- **NVIDIA rate limits (0.60):** NVIDIA's free API is reported at about 40 requests a minute. Pi's agent loop makes calls seconds apart, and B runs and Best share one key.
- **Paid call (0.20):** this needs NVIDIA and OpenRouter's free listing (about 50 requests a day) to be exhausted at the same time.
- **Zero cache hit rate (0.55):** it is not known whether NVIDIA's API reports cached tokens for Lightning. If it does not, every B call records cache_read = 0.
- **Best fails where A passes (0.40):** Best starts on the much weaker B and steps up only after trouble signals. With 5 tasks, one such task is likely.
- **Subtask never called (0.70):** the model decides whether to call the tool, and SWE-rebench tasks rarely need delegation.
- **Budget or ceiling stops a step-up (0.15):** Flash-Lite is cheap ($0.30 in), so $1 is far off. Reaching 40 strong calls needs a long, struggling task.
- **Estimates miss by more than 50% (0.45):** the 300 s cache lifetime and the chars/4 estimate for new messages are both assumptions.
