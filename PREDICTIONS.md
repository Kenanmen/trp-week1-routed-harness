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
